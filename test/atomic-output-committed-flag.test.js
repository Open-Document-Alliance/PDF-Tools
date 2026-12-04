// Whether a write committed is what the disk says, not what the writer
// managed to finish. Once the committed journal is in place, a later
// failure (checking or syncing that journal, cleanup, the directory guard,
// releasing the lock) must not report "not committed" or promise an undo:
// the next save keeps the new outputs.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writePdfOutputAtomic, writePdfOutputsAtomic } from "../server/helpers.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

// The sweep saves once per fault position. It takes about 17 s on Linux but
// 281 s on an Intel Mac (i9-8950HK, macOS 15.8.2, run alone), where saves are
// much slower (bead i1a3); 120 s timed out there in the v0.17.1 gate. This
// leaves about twice the Intel Mac time.
const SWEEP_TIMEOUT_MS = 600_000;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_NAME = ".pdf-tools-output-transaction.lock";
const tempDirectories = [];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

afterEach(async () => {
  while (tempDirectories.length > 0) await removeTestTempDirectory(tempDirectories.pop());
});

// fs whose n-th call (FileHandle methods included) fails with EIO. Calls are
// counted, so a run without a fault says where each transition happened.
function faultingFs(failAt) {
  let calls = 0;
  const tick = () => {
    calls += 1;
    if (calls === failAt) {
      const error = new Error(`injected EIO at fs call ${calls}`);
      error.code = "EIO";
      throw error;
    }
  };
  const wrapHandle = handle => new Proxy(handle, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args) => { tick(); return value.apply(target, args); };
    },
  });
  const fsOps = new Proxy(fs, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return async (...args) => {
        tick();
        const result = await value.apply(target, args);
        return property === "open" ? wrapHandle(result) : result;
      };
    },
  });
  return { fsOps, calls: () => calls };
}

async function batch(label) {
  const directoryPath = await createTestTempDirectory(REPO_ROOT, `atomic-committed-${label}`);
  tempDirectories.push(directoryPath);
  const replace = async (name, original, next) => {
    const targetPath = path.join(directoryPath, name);
    await fs.writeFile(targetPath, original);
    return {
      targetPath,
      bytes: Buffer.from(next),
      overwrite: true,
      expectedExistingIdentity: {
        canonicalPath: path.join(await fs.realpath(directoryPath), name),
        sizeBytes: Buffer.byteLength(original),
        sha256: sha256(Buffer.from(original)),
      },
    };
  };
  const entries = [
    await replace("a.pdf", "A-original", "A-new"),
    await replace("b.pdf", "B-original", "B-new"),
    { targetPath: path.join(directoryPath, "c.pdf"), bytes: Buffer.from("C-new") },
  ];
  return { directoryPath, entries };
}

async function outputs(directoryPath) {
  const read = name => fs.readFile(path.join(directoryPath, name), "utf8").catch(() => null);
  const [a, b, c] = await Promise.all(["a.pdf", "b.pdf", "c.pdf"].map(read));
  if (a === "A-new" && b === "B-new" && c === "C-new") return "new";
  if (a === "A-original" && b === "B-original" && c === null) return "original";
  return `mixed a=${a} b=${b} c=${c}`;
}

describe("the writer reports committed from the journal on disk", () => {
  it("reports every fault from the commit onward truthfully, and the next save agrees", async () => {
    // Find the fs calls between verifying the activated outputs and the end.
    const probe = faultingFs(0);
    let firstCommitCall = null;
    const { entries: probeEntries } = await batch("probe");
    await writePdfOutputsAtomic(probeEntries, {
      fsOps: probe.fsOps,
      async onTransition(observed) {
        if (observed === "activation_verified") firstCommitCall = probe.calls() + 1;
      },
    });
    const lastCall = probe.calls();
    expect(firstCommitCall).toBeGreaterThan(1);
    expect(lastCall).toBeGreaterThan(firstCommitCall);

    const check = async failAt => {
      const { directoryPath, entries } = await batch(`n${failAt}`);
      let reported = "committed";
      let message = "";
      try {
        await writePdfOutputsAtomic(entries, { fsOps: faultingFs(failAt).fsOps });
      } catch (error) {
        if (typeof error.committed !== "boolean") return { failAt, problem: "no committed flag", message: error.message };
        reported = error.committed ? "committed" : "not committed";
        message = error.message;
      }
      // A lock left by a failed release is the only thing that would stop
      // the next save in this same process; a restart clears it.
      await fs.rm(path.join(directoryPath, LOCK_NAME), { recursive: true, force: true });
      await writePdfOutputAtomic(path.join(directoryPath, "z.pdf"), Buffer.from("Z"));
      const truth = await outputs(directoryPath);
      const expected = reported === "committed" ? "new" : "original";
      if (truth !== expected) return { failAt, problem: `reported ${reported}, outputs ${truth}`, message };
      if (reported === "committed" && /undo/.test(message)) return { failAt, problem: "committed but promises an undo", message };
      return null;
    };
    const positions = [];
    for (let failAt = firstCommitCall; failAt <= lastCall; failAt += 1) positions.push(failAt);
    const wrong = [];
    for (let start = 0; start < positions.length; start += 8) {
      const results = await Promise.all(positions.slice(start, start + 8).map(check));
      wrong.push(...results.filter(Boolean));
    }
    expect(wrong).toEqual([]);
  }, SWEEP_TIMEOUT_MS);

  it.each([1, 2, 3, 4, 5])("reports committed when the committed rename took effect but reported an error, and fs call %i after it fails too", async failAfter => {
    const { directoryPath, entries } = await batch(`double-${failAfter}`);
    let after = -1;
    const fsOps = new Proxy(fs, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return async (...args) => {
          if (after >= 0 && ++after === failAfter) {
            throw Object.assign(new Error(`injected EIO ${failAfter} calls after the committed rename`), { code: "EIO" });
          }
          const result = await value.apply(target, args);
          if (
            property === "rename" && after < 0 && String(args[1]).endsWith("-transaction.json")
            && (await fs.readFile(args[1], "utf8")).includes('"state":"committed"')
          ) {
            after = 0;
            throw Object.assign(new Error("injected EIO after the committed rename"), { code: "EIO" });
          }
          return result;
        };
      },
    });
    const outcome = await writePdfOutputsAtomic(entries, { fsOps }).then(() => null, error => error);
    if (outcome !== null) {
      expect(outcome.committed, outcome.message).toBe(true);
      expect(outcome.message).not.toMatch(/undo/);
    }
    await fs.rm(path.join(directoryPath, LOCK_NAME), { recursive: true, force: true });
    await writePdfOutputAtomic(path.join(directoryPath, "z.pdf"), Buffer.from("Z"));
    expect(await outputs(directoryPath)).toBe("new");
  });

  it("does not promise an undo when the committed journal was renamed into place but could not be checked", async () => {
    const { directoryPath, entries } = await batch("renamed-unchecked");
    let committedJournalPublished = false;
    let journalPath = null;
    const fsOps = new Proxy(fs, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return async (...args) => {
          // The first look at the journal after the committed one is
          // renamed into place fails.
          if (committedJournalPublished && args[0] === journalPath && property === "lstat") {
            committedJournalPublished = false;
            const error = new Error("injected EIO checking the published journal");
            error.code = "EIO";
            throw error;
          }
          const result = await value.apply(target, args);
          if (property === "rename" && typeof args[1] === "string" && args[1].endsWith("-transaction.json")) {
            const published = await fs.readFile(args[1], "utf8");
            if (published.includes('"state":"committed"')) {
              committedJournalPublished = true;
              journalPath = args[1];
            }
          }
          return result;
        };
      },
    });
    const outcome = await writePdfOutputsAtomic(entries, { fsOps }).then(() => null, error => error);
    if (outcome !== null) {
      expect(outcome.committed).toBe(true);
      expect(outcome.message).not.toMatch(/undo/);
    }
    await writePdfOutputAtomic(path.join(directoryPath, "z.pdf"), Buffer.from("Z"));
    expect(await outputs(directoryPath)).toBe("new");
  });
});
