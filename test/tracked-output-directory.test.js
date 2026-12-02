// A cancelled bulk fill removes the output folders it created, and nothing
// else: each folder is remembered by device and inode when it is created, and
// removed only while it is still that directory, empty, and allowed.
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
    await fs.mkdir(path.join(allowed, "a", "sub"), { recursive: true });
    expect(await recreated.removeCreated()).toEqual([path.join(allowed, "a", "sub"), path.join(allowed, "a")]);
    expect(await state(path.join(allowed, "a", "sub"))).toBe("dir");

    const occupied = await createTrackedOutputDirectory(path.join(allowed, "b", "sub"), { isAllowed });
    await fs.writeFile(path.join(allowed, "b", "someone.txt"), "x");
    expect(await occupied.removeCreated()).toEqual([path.join(allowed, "b")]);
    expect(await state(path.join(allowed, "b", "someone.txt"))).toBe("dir");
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
