// A lock left behind by a lock step that failed (publishing or releasing it)
// never stops a folder from saving: the next writer reclaims it. A lock that
// a running writer holds is never taken.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writePdfOutputAtomic } from "../server/helpers.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_NAME = ".pdf-tools-output-transaction.lock";
const tempDirectories = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirectories.length > 0) await removeTestTempDirectory(tempDirectories.pop());
});

async function folder(label) {
  const directoryPath = await createTestTempDirectory(REPO_ROOT, `atomic-lock-${label}`);
  tempDirectories.push(directoryPath);
  return directoryPath;
}

// fs that fails the nth call of `method` on the lock folder itself.
function failOnLock(directoryPath, method, nth) {
  const lockPath = path.join(directoryPath, LOCK_NAME);
  let seen = 0;
  return new Proxy(fs, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return async (...args) => {
        if (property === method && args[0] === lockPath && ++seen === nth) {
          throw Object.assign(new Error(`injected EIO on ${method}`), { code: "EIO" });
        }
        return value.apply(target, args);
      };
    },
  });
}

const save = (directoryPath, name, options) => writePdfOutputAtomic(path.join(directoryPath, name), Buffer.from(name), options)
  .then(() => "saved", error => error.code);

async function lockLeft(directoryPath) {
  return fs.readdir(path.join(directoryPath, LOCK_NAME)).catch(() => null);
}

async function writeLock(directoryPath, owner) {
  const lockPath = path.join(directoryPath, LOCK_NAME);
  await fs.mkdir(lockPath, { mode: 0o700 });
  await fs.chmod(lockPath, 0o700);
  if (owner) await fs.writeFile(path.join(lockPath, "owner.json"), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  return lockPath;
}

describe("an abandoned output lock", () => {
  it("is reclaimed in the same process when releasing it failed with its owner record still inside", async () => {
    const directoryPath = await folder("owner-left");
    // The second look inside the lock folder is the release's.
    expect(await save(directoryPath, "a.pdf", { fsOps: failOnLock(directoryPath, "readdir", 2) })).toBe("EIO");
    expect(await lockLeft(directoryPath)).toEqual(["owner.json"]);
    expect(await save(directoryPath, "b.pdf")).toBe("saved");
    expect(await lockLeft(directoryPath)).toBeNull();
  });

  it("is reclaimed in the same process when its folder was emptied but could not be removed", async () => {
    const directoryPath = await folder("empty-left");
    expect(await save(directoryPath, "a.pdf", { fsOps: failOnLock(directoryPath, "rmdir", 1) })).toBe("EIO");
    expect(await lockLeft(directoryPath)).toEqual([]);
    expect(await save(directoryPath, "b.pdf")).toBe("saved");
    expect(await lockLeft(directoryPath)).toBeNull();
  });

  it("left empty by another process is treated as a release in progress, then reclaimed once it stays empty", async () => {
    const directoryPath = await folder("empty-other");
    const lockPath = await writeLock(directoryPath, null);
    expect(await save(directoryPath, "a.pdf")).toBe("ATOMIC_OUTPUT_LOCK_FAILED");
    const minuteAgo = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, minuteAgo, minuteAgo);
    expect(await save(directoryPath, "b.pdf")).toBe("saved");
    expect(await lockLeft(directoryPath)).toBeNull();
  });

  it("is never taken from a writer in this process that still holds it", async () => {
    const directoryPath = await folder("held");
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let reachedLock;
    const locked = new Promise(resolve => { reachedLock = resolve; });
    const first = save(directoryPath, "a.pdf", {
      async onTransition(observed) {
        if (observed === "lock_acquired") {
          reachedLock();
          await held;
        }
      },
    });
    await locked;
    expect(await save(directoryPath, "b.pdf")).toBe("ATOMIC_OUTPUT_CONCURRENT");
    release();
    expect(await first).toBe("saved");
    expect(await save(directoryPath, "c.pdf")).toBe("saved");
  });

  it("is never taken when it names this process but another thread or module copy", async () => {
    const directoryPath = await folder("other-thread");
    await writeLock(directoryPath, {
      schema_version: 1,
      pid: process.pid,
      token: "t987654.another-instance.lock",
      created_at: new Date().toISOString(),
    });
    expect(await save(directoryPath, "a.pdf")).toBe("ATOMIC_OUTPUT_CONCURRENT");
    expect(await lockLeft(directoryPath)).toEqual(["owner.json"]);
  });

  it("left empty with a modification time ahead of this clock is reclaimed once this process has seen it unchanged long enough", async () => {
    const directoryPath = await folder("empty-future");
    const lockPath = await writeLock(directoryPath, null);
    const hourAhead = new Date(Date.now() + 3_600_000);
    await fs.utimes(lockPath, hourAhead, hourAhead);
    expect(await save(directoryPath, "a.pdf")).toBe("ATOMIC_OUTPUT_LOCK_FAILED");
    const seenAt = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(seenAt + 11_000);
    expect(await save(directoryPath, "b.pdf")).toBe("saved");
    expect(await lockLeft(directoryPath)).toBeNull();
  });
});

describe("reclaiming a stale output lock", () => {
  async function deadPid() {
    return Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString());
  }

  const seeds = {
    async "an empty folder left for a minute"(directoryPath) {
      const lockPath = await writeLock(directoryPath, null);
      const minuteAgo = new Date(Date.now() - 60_000);
      await fs.utimes(lockPath, minuteAgo, minuteAgo);
    },
    async "a folder this module emptied and could not remove"(directoryPath) {
      expect(await save(directoryPath, "seed.pdf", { fsOps: failOnLock(directoryPath, "rmdir", 1) })).toBe("EIO");
    },
    async "a lock this module could not release"(directoryPath) {
      expect(await save(directoryPath, "seed.pdf", { fsOps: failOnLock(directoryPath, "readdir", 2) })).toBe("EIO");
    },
    async "a lock whose process is gone"(directoryPath) {
      await writeLock(directoryPath, {
        schema_version: 1,
        pid: await deadPid(),
        token: "00000000-0000-4000-8000-000000000000",
        created_at: new Date().toISOString(),
      });
    },
  };

  // X judges the lock stale and stalls at `phase`; meanwhile Y reclaims the
  // same lock and publishes its own, which can reuse the old folder's inode.
  // X must not take Y's lock, and nobody else may get in while Y holds it.
  describe.each(Object.keys(seeds))("from %s", seed => {
    it.each(["before_stale_lock_rename", "before_stale_lock_rename_commit"])(
      "never takes a newer lock when the reclaim stalls at %s",
      async phase => {
        const directoryPath = await folder("reclaim-race");
        const lockPath = path.join(directoryPath, LOCK_NAME);
        await seeds[seed](directoryPath);
        let holders = 0;
        let maxHolders = 0;
        let releaseAll;
        const released = new Promise(resolve => { releaseAll = resolve; });
        let yHolds;
        const yAcquired = new Promise(resolve => { yHolds = resolve; });
        const hold = name => async observed => {
          if (observed !== "lock_acquired") return;
          holders += 1;
          maxHolders = Math.max(maxHolders, holders);
          if (name === "Y") yHolds();
          await released;
          holders -= 1;
        };
        let xStalled;
        const xAtPhase = new Promise(resolve => { xStalled = resolve; });
        let stalled = false;
        const x = save(directoryPath, "x.pdf", {
          onTransition: hold("X"),
          async beforeDirectoryGuard(observed) {
            if (observed !== phase || stalled) return;
            stalled = true;
            xStalled();
            await yAcquired;
          },
        });
        expect(await Promise.race([xAtPhase.then(() => "stalled"), x])).toBe("stalled");
        const y = save(directoryPath, "y.pdf", { onTransition: hold("Y") });
        await yAcquired;
        expect(await x).toBe("ATOMIC_OUTPUT_CONCURRENT");
        expect(await fs.readdir(lockPath)).toEqual(["owner.json"]);
        expect(await save(directoryPath, "z.pdf", { onTransition: hold("Z") })).toBe("ATOMIC_OUTPUT_CONCURRENT");
        releaseAll();
        expect(await y).toBe("saved");
        expect(maxHolders).toBe(1);
        expect(await lockLeft(directoryPath)).toBeNull();
        expect(await save(directoryPath, "after.pdf")).toBe("saved");
      },
    );
  });

  it("does not fail a release whose emptied folder another writer already reclaimed", async () => {
    const directoryPath = await folder("release-reclaimed");
    const lockPath = path.join(directoryPath, LOCK_NAME);
    let reclaimed = false;
    const result = await save(directoryPath, "a.pdf", {
      async beforeDirectoryGuard(observed) {
        if (observed !== "before_lock_directory_removal" || reclaimed) return;
        reclaimed = true;
        await fs.rename(lockPath, `${lockPath}.stale-00000000-0000-4000-8000-000000000000`);
      },
    });
    expect(reclaimed).toBe(true);
    expect(result).toBe("saved");
    expect(await fs.readFile(path.join(directoryPath, "a.pdf"), "utf8")).toBe("a.pdf");
  });
});

describe("a lock candidate left by a process that crashed while taking the lock", () => {
  it("is removed by the next save once that process is gone", async () => {
    const directoryPath = await folder("candidate-crash");
    const helpersUrl = pathToFileURL(path.join(REPO_ROOT, "server/helpers.js")).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const { writePdfOutputAtomic } = await import(${JSON.stringify(helpersUrl)});
      await writePdfOutputAtomic(${JSON.stringify(path.join(directoryPath, "a.pdf"))}, Buffer.from("a"), {
        beforeDirectoryGuard: async phase => { if (phase === "before_lock_publish") process.kill(process.pid, "SIGKILL"); },
      });
    `]);
    expect(child.signal).toBe("SIGKILL");
    const candidates = names => names.filter(name => name.startsWith(`${LOCK_NAME}.candidate-`));
    expect(candidates(await fs.readdir(directoryPath))).toHaveLength(1);
    expect(await save(directoryPath, "b.pdf")).toBe("saved");
    expect(candidates(await fs.readdir(directoryPath))).toEqual([]);
  });
});
