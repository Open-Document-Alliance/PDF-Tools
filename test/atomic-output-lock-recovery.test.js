// A lock left behind by a lock step that failed (publishing or releasing it)
// never stops a folder from saving: the next writer reclaims it. A lock that
// a running writer holds is never taken.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writePdfOutputAtomic } from "../server/helpers.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_NAME = ".pdf-tools-output-transaction.lock";
const tempDirectories = [];

afterEach(async () => {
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
});
