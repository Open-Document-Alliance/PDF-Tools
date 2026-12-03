// A cancelled bulk fill removes the output folders it created, and nothing
// else: each folder is remembered by device, inode and birth time when it is
// created, and removed only while it is still that directory, empty, and
// allowed.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTrackedOutputDirectory } from "../server/helpers.js";

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

async function setup() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-tracked-dirs-")));
  roots.push(root);
  const allowed = path.join(root, "allowed");
  const outside = path.join(root, "outside");
  await fs.mkdir(allowed);
  await fs.mkdir(path.join(outside, "sub"), { recursive: true });
  const isAllowed = real => real === allowed || real.startsWith(`${allowed}${path.sep}`);
  return { allowed, outside, isAllowed };
}

const state = target => fs.lstat(target).then(stat => (stat.isSymbolicLink() ? "symlink" : "dir"), () => "gone");

describe("createTrackedOutputDirectory", () => {
  it("removes exactly the folders it created, deepest first", async () => {
    const { allowed, isAllowed } = await setup();
    const tracked = await createTrackedOutputDirectory(path.join(allowed, "new", "sub"), { isAllowed });
    expect(tracked.created).toEqual([path.join(allowed, "new", "sub"), path.join(allowed, "new")]);
    expect(await tracked.removeCreated()).toEqual([]);
    expect(await state(path.join(allowed, "new"))).toBe("gone");
    expect(await state(allowed)).toBe("dir");
  });

  it("never follows a created folder swapped for a symlink to an outside folder", async () => {
    const { allowed, outside, isAllowed } = await setup();
    const tracked = await createTrackedOutputDirectory(path.join(allowed, "new", "sub"), { isAllowed });
    await fs.rm(path.join(allowed, "new"), { recursive: true });
    await fs.symlink(outside, path.join(allowed, "new"));
    const left = await tracked.removeCreated();
    expect(await state(path.join(outside, "sub"))).toBe("dir");
    expect(await state(path.join(allowed, "new"))).toBe("symlink");
    expect(left).toEqual([path.join(allowed, "new", "sub"), path.join(allowed, "new")]);
  });

  it("leaves a folder recreated by someone else, and a folder that holds a file", async () => {
    const { allowed, isAllowed } = await setup();
    const recreated = await createTrackedOutputDirectory(path.join(allowed, "a", "sub"), { isAllowed });
    await fs.rm(path.join(allowed, "a"), { recursive: true });
    // A folder recreated within the same tick of the file system's clock can
    // reuse the inode and get the same birth time, and then cannot be told
    // apart from the one this call created (a documented limit, bead de2v).
    // Recreate it after the tick, as another program would in practice.
    await new Promise(resolve => setTimeout(resolve, 50));
    await fs.mkdir(path.join(allowed, "a", "sub"), { recursive: true });
    expect(await recreated.removeCreated()).toEqual([path.join(allowed, "a", "sub"), path.join(allowed, "a")]);
    expect(await state(path.join(allowed, "a", "sub"))).toBe("dir");

    const occupied = await createTrackedOutputDirectory(path.join(allowed, "b", "sub"), { isAllowed });
    await fs.writeFile(path.join(allowed, "b", "someone.txt"), "x");
    expect(await occupied.removeCreated()).toEqual([path.join(allowed, "b")]);
    expect(await state(path.join(allowed, "b", "someone.txt"))).toBe("dir");
  });

  it("records nothing above the first folder mkdir reports, even when the spellings disagree, and names it as left", async () => {
    const { allowed, isAllowed } = await setup();
    const target = path.join(allowed, "new", "sub");
    const fsOps = { ...fs, mkdir: async (dir, options) => { await fs.mkdir(dir, options); return path.join(allowed, "elsewhere-spelling", "new"); } };
    const tracked = await createTrackedOutputDirectory(target, { isAllowed, fsOps });
    expect(tracked.created).toEqual([]);
    expect(await tracked.removeCreated()).toEqual([path.join(allowed, "elsewhere-spelling", "new")]);
    expect(await state(target)).toBe("dir");
  });

  it("removes what it created under a folder reached through a symlink (macOS /tmp, a symlinked allowed folder)", async () => {
    const { allowed, isAllowed } = await setup();
    const alias = path.join(path.dirname(allowed), "alias");
    await fs.symlink(allowed, alias);
    const tracked = await createTrackedOutputDirectory(path.join(alias, "new", "sub"), { isAllowed });
    expect(tracked.created).toEqual([path.join(alias, "new", "sub"), path.join(alias, "new")]);
    expect(await tracked.removeCreated()).toEqual([]);
    expect(await state(path.join(allowed, "new"))).toBe("gone");
  });

  it("removes nothing when that symlink is pointed elsewhere after creation, and names what it left", async () => {
    const { allowed, isAllowed } = await setup();
    const other = path.join(allowed, "other");
    await fs.mkdir(path.join(other, "new", "sub"), { recursive: true });
    const alias = path.join(path.dirname(allowed), "alias");
    await fs.symlink(allowed, alias);
    const tracked = await createTrackedOutputDirectory(path.join(alias, "new", "sub"), { isAllowed });
    await fs.unlink(alias);
    await fs.symlink(other, alias);
    expect(await tracked.removeCreated()).toEqual([path.join(alias, "new", "sub"), path.join(alias, "new")]);
    expect(await state(path.join(allowed, "new", "sub"))).toBe("dir");
    expect(await state(path.join(other, "new", "sub"))).toBe("dir");
  });

  it("re-checks the parent chain before each rmdir: a parent swapped mid-check stops it", async () => {
    const { allowed, isAllowed } = await setup();
    // The redirect target is another allowed folder, so only the chain and
    // real-path checks can tell it from the folder that was created.
    const other = path.join(allowed, "other");
    await fs.mkdir(path.join(other, "sub"), { recursive: true });
    const sub = path.join(allowed, "new", "sub");
    let armed = false;
    const fsOps = {
      ...fs,
      lstat: async (target, options) => {
        const result = await fs.lstat(target, options);
        // Once the cleanup has checked the folder itself, its parent is
        // swapped for a symlink to another folder holding an empty "sub".
        if (armed && target === sub) {
          armed = false;
          await fs.rm(path.join(allowed, "new"), { recursive: true });
          await fs.symlink(other, path.join(allowed, "new"));
        }
        return result;
      },
    };
    const tracked = await createTrackedOutputDirectory(sub, { isAllowed, fsOps });
    expect(tracked.created).toEqual([sub, path.join(allowed, "new")]);
    armed = true;
    expect(await tracked.removeCreated()).toEqual([sub, path.join(allowed, "new")]);
    expect(await state(path.join(other, "sub"))).toBe("dir");
    expect(await state(path.join(allowed, "new"))).toBe("symlink");
  });

  it("removes nothing outside the allowed folders, and nothing it did not create", async () => {
    const { allowed, outside, isAllowed } = await setup();
    const elsewhere = await createTrackedOutputDirectory(path.join(outside, "made"), { isAllowed });
    expect(await elsewhere.removeCreated()).toEqual([path.join(outside, "made")]);
    expect(await state(path.join(outside, "made"))).toBe("dir");
    const existing = await createTrackedOutputDirectory(allowed, { isAllowed });
    expect(existing.created).toEqual([]);
    expect(await existing.removeCreated()).toEqual([]);
    expect(await state(allowed)).toBe("dir");
  });
});
