import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PDF_MERGE_AGGREGATE_LIMIT_MESSAGE,
  PDF_MERGE_MAX_TOTAL_BYTES,
  PDF_INVALID_HEADER_MESSAGE,
  PDF_MUTATION_FILE_LIMIT_MESSAGE,
  PDF_MUTATION_MAX_FILE_BYTES,
  assertCanonicalRecoveryDirectory,
  assertDanglingPdfInputAlias,
  bindCanonicalRecoveryDirectory,
  bindDanglingPdfInputAlias,
  hashBoundedPdfFileSafely,
  preflightBoundedPdfFileSafely,
  preflightPdfMutationInputsWithinMergeLimit,
  readBoundedPdfFileSafely,
  readPdfMutationInputsWithinMergeLimit,
  sameBoundedPdfFileIdentityForPlatform,
  withBoundedPdfFileSafely,
} from "../server/bounded-pdf-file.js";

const CHANGED_MESSAGE = "PDF changed while it was being read. Retry the request.";

function portableStat(overrides = {}) {
  return {
    dev: 41n,
    ino: 9001n,
    size: 1024n,
    mode: 33206n,
    nlink: 1n,
    mtimeNs: 123456789n,
    ctimeNs: 123456780n,
    birthtimeNs: 123456700n,
    ...overrides,
  };
}

describe("sameBoundedPdfFileIdentityForPlatform", () => {
  it("accepts the exact Windows pathname-device-zero shape", () => {
    expect(sameBoundedPdfFileIdentityForPlatform(
      portableStat({ dev: 0n }),
      portableStat({ dev: 2660852064n }),
      "win32",
    )).toBe(true);
  });

  it("rejects the Windows fallback when any retained identity fact drifts", () => {
    const pathname = portableStat({ dev: 0n });
    const descriptor = portableStat({ dev: 2660852064n });
    for (const drift of [
      { ino: 9002n },
      { size: 1025n },
      { mode: 33188n },
      { nlink: 2n },
      { mtimeNs: 123456790n },
      { ctimeNs: 123456781n },
      { birthtimeNs: 123456701n },
    ]) {
      expect(sameBoundedPdfFileIdentityForPlatform(
        pathname,
        { ...descriptor, ...drift },
        "win32",
      )).toBe(false);
    }
  });

  it("rejects different nonzero devices and keeps POSIX device matching exact", () => {
    expect(sameBoundedPdfFileIdentityForPlatform(
      portableStat({ dev: 41n }),
      portableStat({ dev: 42n }),
      "win32",
    )).toBe(false);
    expect(sameBoundedPdfFileIdentityForPlatform(
      portableStat({ dev: 0n }),
      portableStat({ dev: 42n }),
      "linux",
    )).toBe(false);
  });
});

function createRaceFileSystem(hooks = {}) {
  const state = {
    beforeOpenRuns: 0,
    beforeReadRuns: 0,
    afterReadRuns: 0,
    beforeFinalRealpathRuns: 0,
    beforeFinalLstatRuns: 0,
    closeCount: 0,
    openFlags: [],
    openCount: 0,
    readBytes: 0,
    readCount: 0,
    realpathCount: 0,
    lstatCount: 0,
  };
  let readStarted = false;

  const fileSystem = {
    async realpath(filePath) {
      state.realpathCount += 1;
      if (state.realpathCount === 2 && hooks.beforeFinalRealpath) {
        state.beforeFinalRealpathRuns += 1;
        await hooks.beforeFinalRealpath(filePath);
      }
      return fs.realpath(filePath);
    },
    async lstat(filePath, options) {
      state.lstatCount += 1;
      if (state.lstatCount === 2 && hooks.beforeFinalLstat) {
        state.beforeFinalLstatRuns += 1;
        await hooks.beforeFinalLstat(filePath);
      }
      return fs.lstat(filePath, options);
    },
    async open(filePath, flags) {
      state.openCount += 1;
      state.openFlags.push(flags);
      if (hooks.beforeOpen) {
        state.beforeOpenRuns += 1;
        await hooks.beforeOpen(filePath);
      }
      const handle = await fs.open(filePath, flags);
      return {
        stat: options => handle.stat(options),
        async read(buffer, offset, length, position) {
          state.readCount += 1;
          if (!readStarted && hooks.beforeRead) {
            state.beforeReadRuns += 1;
            await hooks.beforeRead(filePath);
          }
          const boundedLength = hooks.maxReadBytes ? Math.min(length, hooks.maxReadBytes) : length;
          const result = await handle.read(buffer, offset, boundedLength, position);
          state.readBytes += result.bytesRead;
          if (!readStarted) {
            readStarted = true;
            if (hooks.afterRead) {
              state.afterReadRuns += 1;
              await hooks.afterRead(filePath, result);
            }
          }
          return result;
        },
        async close() {
          state.closeCount += 1;
          return handle.close();
        },
      };
    },
  };
  return { fileSystem, state };
}

async function expectChanged(readPromise) {
  await expect(readPromise).rejects.toMatchObject({
    code: "PDF_CHANGED_DURING_READ",
    message: CHANGED_MESSAGE,
  });
}

describe("readBoundedPdfFileSafely", () => {
  let temporaryRoot;
  let pdfPath;
  let allowedPaths;

  beforeEach(async () => {
    temporaryRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "pdf-tools-bounded-read-")),
    );
    pdfPath = path.join(temporaryRoot, "source.pdf");
    await fs.writeFile(pdfPath, Buffer.from("%PDF-stable-fixture"));
    allowedPaths = [];
  });

  afterEach(async () => {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  });

  const pathPolicy = canonicalPath => {
    allowedPaths.push(canonicalPath);
    if (
      canonicalPath !== temporaryRoot
      && !canonicalPath.startsWith(temporaryRoot + path.sep)
    ) {
      throw new Error("Path is outside the test root.");
    }
  };

  it("returns the exact stable descriptor bytes and rechecks the canonical allowed path", async () => {
    const expected = await fs.readFile(pdfPath);
    const { fileSystem, state } = createRaceFileSystem();
    const result = await readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });

    expect(result.bytes.equals(expected)).toBe(true);
    expect(result.sizeBytes).toBe(expected.length);
    expect(result.canonicalPath).toBe(pdfPath);
    const sourceStats = await fs.stat(pdfPath, { bigint: true });
    expect(result.fileIdentity).toEqual({
      device: String(sourceStats.dev),
      inode: String(sourceStats.ino),
    });
    expect(allowedPaths).toEqual([pdfPath, pdfPath]);
    expect(state).toMatchObject({ openCount: 1, realpathCount: 3, lstatCount: 2, closeCount: 1 });
    if (Number.isInteger(fsConstants.O_NOFOLLOW)) {
      expect(state.openFlags[0] & fsConstants.O_NOFOLLOW).toBe(fsConstants.O_NOFOLLOW);
    }
  });

  it("keeps the no-follow descriptor open through semantic work and rejects in-place mutation", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    let callbackRan = false;
    await expectChanged(withBoundedPdfFileSafely(
      pdfPath,
      1024,
      {
        fileSystem,
        constants: fsConstants,
        assertPathAllowed: pathPolicy,
      },
      async source => {
        callbackRan = true;
        expect(state.closeCount).toBe(0);
        expect(source.bytes.toString("utf8")).toBe("%PDF-stable-fixture");
        expect(source.sha256).toBe(
          createHash("sha256").update(source.bytes).digest("hex"),
        );
        await fs.writeFile(pdfPath, Buffer.from("%PDF-mutated-fixture"));
        return "must-not-be-accepted";
      },
    ));
    expect(callbackRan).toBe(true);
    expect(state.closeCount).toBe(1);
  });

  it("assembles an exact stable result across deterministic partial descriptor reads", async () => {
    const expected = await fs.readFile(pdfPath);
    const { fileSystem, state } = createRaceFileSystem({ maxReadBytes: 3 });
    const result = await readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });
    expect(result.bytes.equals(expected)).toBe(true);
    expect(state.readCount).toBe(Math.ceil(expected.length / 3));
    expect(state.closeCount).toBe(1);
  });

  it("streams an exact SHA-256 identity without allocating the complete file", async () => {
    const expected = await fs.readFile(pdfPath);
    const expectedSha256 = createHash("sha256")
      .update(expected)
      .digest("hex");
    const { fileSystem, state } = createRaceFileSystem({ maxReadBytes: 2 });
    const result = await hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      chunkBytes: 3,
    });

    expect(result).toMatchObject({
      sha256: expectedSha256,
      sizeBytes: expected.length,
      canonicalPath: pdfPath,
    });
    expect(state.readCount).toBe(Math.ceil(expected.length / 2));
    expect(state.closeCount).toBe(1);
    expect(allowedPaths).toEqual([pdfPath, pdfPath]);
  });

  it("rejects pathname replacement during streamed identity hashing", async () => {
    const original = await fs.readFile(pdfPath);
    const { fileSystem, state } = createRaceFileSystem({
      afterRead: async filePath => {
        const replacement = path.join(temporaryRoot, "identity-replacement.pdf");
        await fs.writeFile(replacement, Buffer.from(original).fill(0x59));
        await fs.rename(replacement, filePath);
      },
    });
    await expectChanged(hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      chunkBytes: 4,
    }));
    expect(state.closeCount).toBe(1);
  });

  it("rejects an oversized identity input before any descriptor read", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    await expect(hashBoundedPdfFileSafely(pdfPath, 3, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      createSizeLimitError() {
        const error = new Error(PDF_MUTATION_FILE_LIMIT_MESSAGE);
        error.code = "PDF_INPUT_TOO_LARGE";
        return error;
      },
    })).rejects.toMatchObject({
      code: "PDF_INPUT_TOO_LARGE",
      message: PDF_MUTATION_FILE_LIMIT_MESSAGE,
    });
    expect(state).toMatchObject({ readCount: 0, closeCount: 1 });
  });

  it("rejects a non-PDF regular file after a bounded header check", async () => {
    await fs.writeFile(pdfPath, Buffer.from("ordinary private profile bytes"));
    const { fileSystem, state } = createRaceFileSystem({ maxReadBytes: 3 });
    await expect(hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      chunkBytes: 4,
    })).rejects.toMatchObject({
      code: "PDF_INVALID_HEADER",
      message: PDF_INVALID_HEADER_MESSAGE,
    });
    expect(state.readCount).toBeGreaterThan(0);
    expect(state.closeCount).toBe(1);
  });

  it("can bind parser-authoritative encrypted fixtures without a visible PDF header", async () => {
    const bytes = Buffer.from("xxxxx1.7\nsynthetic parser-authoritative bytes");
    await fs.writeFile(pdfPath, bytes);
    const result = await hashBoundedPdfFileSafely(pdfPath, 1024, {
      assertPathAllowed: pathPolicy,
      requirePdfHeader: false,
      chunkBytes: 7,
    });
    expect(result.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(result.sizeBytes).toBe(bytes.length);
  });

  it("stops a large non-PDF identity read after the 1,024-byte header window", async () => {
    await fs.writeFile(pdfPath, Buffer.alloc(1024 * 1024, 0x58));
    const { fileSystem, state } = createRaceFileSystem();
    await expect(hashBoundedPdfFileSafely(pdfPath, 2 * 1024 * 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    })).rejects.toMatchObject({
      code: "PDF_INVALID_HEADER",
      message: PDF_INVALID_HEADER_MESSAGE,
    });
    expect(state.readBytes).toBe(1024);
    expect(state.readCount).toBe(1);
    expect(state.closeCount).toBe(1);
  });

  it("accepts a PDF header within the first 1,024 bytes", async () => {
    const bytes = Buffer.concat([
      Buffer.alloc(1000, 0x20),
      Buffer.from("%PDF-1.7\n%%EOF\n"),
    ]);
    await fs.writeFile(pdfPath, bytes);
    const { fileSystem } = createRaceFileSystem({ maxReadBytes: 7 });
    const result = await hashBoundedPdfFileSafely(pdfPath, 2048, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      chunkBytes: 11,
    });
    expect(result.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it.runIf(process.platform !== "win32")("rejects a requested symlink retargeted after hashing", async () => {
    const firstTarget = pdfPath;
    const secondTarget = path.join(temporaryRoot, "second-target.pdf");
    const aliasPath = path.join(temporaryRoot, "identity-alias.pdf");
    await fs.writeFile(secondTarget, Buffer.from("%PDF-second-target"));
    await fs.symlink(firstTarget, aliasPath);
    const { fileSystem, state } = createRaceFileSystem({
      beforeFinalRealpath: async filePath => {
        expect(filePath).toBe(aliasPath);
        await fs.unlink(aliasPath);
        await fs.symlink(secondTarget, aliasPath);
      },
    });

    await expectChanged(hashBoundedPdfFileSafely(aliasPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      chunkBytes: 4,
    }));
    expect(state.beforeFinalRealpathRuns).toBe(1);
    expect(state.closeCount).toBe(1);
  });

  it("rejects growth during identity hashing before accepting the header", async () => {
    const { fileSystem, state } = createRaceFileSystem({
      afterRead: async filePath => fs.appendFile(filePath, "-growth"),
    });
    await expectChanged(hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      chunkBytes: 4,
    }));
    expect(state.afterReadRuns).toBe(1);
    expect(state.closeCount).toBe(1);
  });

  it("shares the O_RDONLY fallback and closes after identity hashing", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    const result = await hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: { O_RDONLY: fsConstants.O_RDONLY },
      assertPathAllowed: pathPolicy,
      chunkBytes: 4,
    });
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(state.openFlags).toEqual([fsConstants.O_RDONLY]);
    expect(state.closeCount).toBe(1);
  });

  it("bounds the exported identity hash buffer option before opening", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    await expect(hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      chunkBytes: 8 * 1024 * 1024 + 1,
    })).rejects.toThrow("no greater than 8388608");
    expect(state.openCount).toBe(0);
  });

  it("does not open a file when the canonical allowed-path policy rejects it", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    await expect(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: () => { throw new Error("denied by policy"); },
    })).rejects.toThrow("denied by policy");
    expect(state.openCount).toBe(0);
  });

  it("uses only O_RDONLY when the host does not expose O_NOFOLLOW", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    const result = await readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: { O_RDONLY: fsConstants.O_RDONLY },
      assertPathAllowed: pathPolicy,
    });
    expect(result.bytes.toString()).toBe("%PDF-stable-fixture");
    expect(state.openFlags).toEqual([fsConstants.O_RDONLY]);
    expect(state.closeCount).toBe(1);
  });

  it("rejects growth after the descriptor read and closes the descriptor", async () => {
    const { fileSystem, state } = createRaceFileSystem({
      afterRead: async filePath => fs.appendFile(filePath, "-growth"),
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }));
    expect(state.afterReadRuns).toBe(1);
    expect((await fs.stat(pdfPath)).size).toBeGreaterThan(Buffer.byteLength("%PDF-stable-fixture"));
    expect(state.closeCount).toBe(1);
  });

  it("rejects truncation before the descriptor read and closes the descriptor", async () => {
    const { fileSystem, state } = createRaceFileSystem({
      beforeRead: async filePath => fs.truncate(filePath, 0),
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }));
    expect(state.beforeReadRuns).toBe(1);
    expect((await fs.stat(pdfPath)).size).toBe(0);
    expect(state.closeCount).toBe(1);
  });

  it("rejects same-inode timestamp drift and closes the descriptor", async () => {
    const future = new Date("2040-01-02T03:04:05.000Z");
    const { fileSystem, state } = createRaceFileSystem({
      afterRead: async filePath => fs.utimes(filePath, future, future),
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }));
    expect(state.afterReadRuns).toBe(1);
    expect((await fs.stat(pdfPath)).mtimeMs).toBe(future.getTime());
    expect(state.closeCount).toBe(1);
  });

  it.runIf(process.platform !== "win32")("rejects a same-size final pathname replacement by inode identity", async () => {
    const original = await fs.readFile(pdfPath);
    const { fileSystem, state } = createRaceFileSystem({
      afterRead: async filePath => {
        const replacement = path.join(temporaryRoot, "replacement.pdf");
        await fs.writeFile(replacement, Buffer.from(original).fill(0x58));
        await fs.rename(replacement, filePath);
      },
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }));
    expect(state.afterReadRuns).toBe(1);
    expect((await fs.readFile(pdfPath)).equals(original)).toBe(false);
    expect(state.closeCount).toBe(1);
  });

  it.runIf(process.platform === "linux")("uses O_NOFOLLOW to reject a final-component symlink inserted before open", async () => {
    expect(Number.isInteger(fsConstants.O_NOFOLLOW)).toBe(true);
    const movedPath = path.join(temporaryRoot, "moved.pdf");
    const { fileSystem, state } = createRaceFileSystem({
      beforeOpen: async filePath => {
        await fs.rename(filePath, movedPath);
        await fs.symlink(movedPath, filePath);
      },
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }));
    expect(state.beforeOpenRuns).toBe(1);
    expect(state.openFlags[0] & fsConstants.O_NOFOLLOW).toBe(fsConstants.O_NOFOLLOW);
    expect(state.closeCount).toBe(0);
  });

  it.runIf(process.platform === "linux")("falls back to O_RDONLY without O_NOFOLLOW and still detects a final symlink race", async () => {
    const movedPath = path.join(temporaryRoot, "moved-fallback.pdf");
    const { fileSystem, state } = createRaceFileSystem({
      beforeOpen: async filePath => {
        await fs.rename(filePath, movedPath);
        await fs.symlink(movedPath, filePath);
      },
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: { O_RDONLY: fsConstants.O_RDONLY },
      assertPathAllowed: pathPolicy,
    }));
    expect(state.beforeOpenRuns).toBe(1);
    expect(state.openFlags).toEqual([fsConstants.O_RDONLY]);
    expect(state.closeCount).toBe(1);
  });

  it.runIf(process.platform === "linux")("rejects a final symlink inserted after the descriptor identity check", async () => {
    const movedPath = path.join(temporaryRoot, "moved-after-read.pdf");
    const { fileSystem, state } = createRaceFileSystem({
      beforeFinalLstat: async filePath => {
        await fs.rename(filePath, movedPath);
        await fs.symlink(movedPath, filePath);
      },
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }));
    expect(state.beforeFinalLstatRuns).toBe(1);
    expect((await fs.lstat(pdfPath)).isSymbolicLink()).toBe(true);
    expect(state.closeCount).toBe(1);
  });

  it.runIf(process.platform === "linux")("rejects an ancestor-directory symlink swap on the final canonical check", async () => {
    const ancestor = path.join(temporaryRoot, "ancestor");
    const movedAncestor = path.join(temporaryRoot, "ancestor-moved");
    await fs.mkdir(ancestor);
    pdfPath = path.join(ancestor, "source.pdf");
    await fs.writeFile(pdfPath, "%PDF-ancestor-fixture");
    const { fileSystem, state } = createRaceFileSystem({
      beforeFinalRealpath: async () => {
        await fs.rename(ancestor, movedAncestor);
        await fs.symlink(movedAncestor, ancestor);
      },
    });
    await expectChanged(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }));
    expect(state.beforeFinalRealpathRuns).toBe(1);
    expect(await fs.realpath(ancestor)).toBe(movedAncestor);
    expect(state.closeCount).toBe(1);
  });

  it("closes the descriptor when the bound check rejects the file", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    await expect(readBoundedPdfFileSafely(pdfPath, 3, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    })).rejects.toThrow("read_pdf_layout accepts source PDFs up to 250 MiB.");
    expect(state.closeCount).toBe(1);
  });

  it("uses the caller's stable typed resource-limit error and still closes the descriptor", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    await expect(readBoundedPdfFileSafely(pdfPath, 3, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      createSizeLimitError() {
        const error = new Error(PDF_MUTATION_FILE_LIMIT_MESSAGE);
        error.code = "PDF_INPUT_TOO_LARGE";
        return error;
      },
    })).rejects.toMatchObject({
      code: "PDF_INPUT_TOO_LARGE",
      message: PDF_MUTATION_FILE_LIMIT_MESSAGE,
    });
    expect(state.closeCount).toBe(1);
  });

  it("preflights an oversized descriptor without reading or allocating file contents", async () => {
    const { fileSystem, state } = createRaceFileSystem();
    await expect(preflightBoundedPdfFileSafely(pdfPath, 3, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
      createSizeLimitError() {
        const error = new Error(PDF_MUTATION_FILE_LIMIT_MESSAGE);
        error.code = "PDF_INPUT_TOO_LARGE";
        return error;
      },
    })).rejects.toMatchObject({
      code: "PDF_INPUT_TOO_LARGE",
      message: PDF_MUTATION_FILE_LIMIT_MESSAGE,
    });
    expect(state).toMatchObject({ openCount: 1, readCount: 0, closeCount: 1 });
  });

  it("rejects deterministic recovery-directory inode substitution", async () => {
    const recoveryDirectory = path.join(temporaryRoot, "recovery-directory");
    const movedDirectory = path.join(temporaryRoot, "recovery-directory-moved");
    await fs.mkdir(recoveryDirectory);
    const binding = await bindCanonicalRecoveryDirectory(recoveryDirectory, {
      assertPathAllowed: pathPolicy,
    });
    await fs.writeFile(path.join(recoveryDirectory, "contents-change-is-safe"), "value");
    await expect(assertCanonicalRecoveryDirectory(binding, {
      assertPathAllowed: pathPolicy,
    })).resolves.toEqual(binding);

    await fs.rename(recoveryDirectory, movedDirectory);
    await fs.mkdir(recoveryDirectory);
    await expect(assertCanonicalRecoveryDirectory(binding, {
      assertPathAllowed: pathPolicy,
    })).rejects.toMatchObject({
      code: "PDF_RECOVERY_DIRECTORY_CHANGED",
      message: "PDF recovery directory changed during input preparation. Retry the request.",
    });
  });

  it.runIf(process.platform !== "win32")(
    "rejects deterministic dangling-alias substitution after binding",
    async () => {
      const actualDirectory = path.join(temporaryRoot, "dangling-alias-actual");
      const aliasDirectory = path.join(temporaryRoot, "dangling-alias-links");
      const targetPath = path.join(actualDirectory, "missing.pdf");
      const aliasPath = path.join(aliasDirectory, "input.pdf");
      await fs.mkdir(actualDirectory);
      await fs.mkdir(aliasDirectory);
      await fs.symlink(path.relative(aliasDirectory, targetPath), aliasPath);

      const binding = await bindDanglingPdfInputAlias(aliasPath, {
        assertPathAllowed: pathPolicy,
      });
      await expect(assertDanglingPdfInputAlias(binding, {
        assertPathAllowed: pathPolicy,
        allowPresentTarget: false,
      })).resolves.toBe(binding);

      await fs.unlink(aliasPath);
      await fs.symlink(path.relative(aliasDirectory, targetPath), aliasPath);
      await expect(assertDanglingPdfInputAlias(binding, {
        assertPathAllowed: pathPolicy,
      })).rejects.toMatchObject({
        code: "PDF_INPUT_ALIAS_CHANGED",
        message: "PDF input alias changed during recovery. Retry the request.",
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects a dangling alias whose final target is another symlink",
    async () => {
      const actualDirectory = path.join(temporaryRoot, "alias-chain-actual");
      const aliasDirectory = path.join(temporaryRoot, "alias-chain-links");
      const chainedTargetPath = path.join(actualDirectory, "chained.pdf");
      const absentTargetPath = path.join(actualDirectory, "absent.pdf");
      const aliasPath = path.join(aliasDirectory, "input.pdf");
      await fs.mkdir(actualDirectory);
      await fs.mkdir(aliasDirectory);
      await fs.symlink(absentTargetPath, chainedTargetPath);
      await fs.symlink(chainedTargetPath, aliasPath);

      await expect(bindDanglingPdfInputAlias(aliasPath, {
        assertPathAllowed: pathPolicy,
      })).rejects.toMatchObject({
        code: "PDF_INPUT_ALIAS_UNSAFE",
        message: "PDF input alias has an unsafe or unsupported target.",
      });
    },
  );
});

// A cloud-synced folder (iCloud Drive's Desktop and Documents) downloads an
// evicted file the first time it is read, and the download moves the file's
// change time and nothing else: same inode, size, mode, link count and
// modification time. Measured 2026-12-01 in Claude Desktop on macOS, where the
// first get_pdf_info on such a file failed as "changed while it was being
// read" and an immediate retry succeeded. The seam fakes that move, because a
// real one cannot be made deterministic: ext4 stamps change times from a
// coarse clock, so a chmod right after a write can leave ctime where it was.
function createMaterializingFileSystem({
  materializeOnOpens = [],
  materializeAfter = "read",
  beforeRealpath = null,
  // Start as a placeholder: a size but no blocks, downloaded by its first
  // read. The first download of a newly uploaded file also moves its
  // modification and birth times by a few nanoseconds, as iCloud did.
  placeholder = false,
  afterDownload = null,
} = {}) {
  const state = { openCount: 0, closeCount: 0, realpathCount: 0, materializations: 0, downloads: 0 };
  let ctimeOffsetNs = 0n;
  let mtimeOffsetNs = 0n;
  let birthtimeOffsetNs = 0n;
  let isPlaceholder = placeholder;
  const withOffset = stats => {
    if (ctimeOffsetNs === 0n && mtimeOffsetNs === 0n && birthtimeOffsetNs === 0n && !isPlaceholder) return stats;
    const shifted = Object.create(stats);
    shifted.ctimeNs = stats.ctimeNs + ctimeOffsetNs;
    shifted.ctimeMs = stats.ctimeMs + ctimeOffsetNs / 1_000_000n;
    shifted.mtimeNs = stats.mtimeNs + mtimeOffsetNs;
    shifted.birthtimeNs = stats.birthtimeNs + birthtimeOffsetNs;
    if (isPlaceholder) shifted.blocks = 0n;
    return shifted;
  };
  const materialize = () => {
    state.materializations += 1;
    ctimeOffsetNs += 1_000_000n;
  };
  const download = async () => {
    isPlaceholder = false;
    state.downloads += 1;
    ctimeOffsetNs += 1_000_000n;
    mtimeOffsetNs -= 33n;
    birthtimeOffsetNs -= 56n;
    if (afterDownload) await afterDownload();
  };
  const fileSystem = {
    async realpath(filePath) {
      state.realpathCount += 1;
      if (beforeRealpath) await beforeRealpath(state.realpathCount, filePath);
      return fs.realpath(filePath);
    },
    async lstat(filePath, options) {
      return withOffset(await fs.lstat(filePath, options));
    },
    async open(filePath, flags) {
      state.openCount += 1;
      const materializes = materializeOnOpens.includes(state.openCount);
      let pending = materializes;
      const handle = await fs.open(filePath, flags);
      return {
        async stat(options) {
          const stats = withOffset(await handle.stat(options));
          if (pending && materializeAfter === "stat") {
            pending = false;
            materialize();
          }
          return stats;
        },
        async read(...args) {
          if (isPlaceholder) await download();
          const result = await handle.read(...args);
          if (pending && materializeAfter === "read") {
            pending = false;
            materialize();
          }
          return result;
        },
        async close() {
          state.closeCount += 1;
          return handle.close();
        },
      };
    },
    materialize,
  };
  return { fileSystem, state };
}

describe("bounded reads of a file a cloud provider downloads mid-read", () => {
  let temporaryRoot;
  let pdfPath;
  const expected = Buffer.from("%PDF-evicted-fixture");

  beforeEach(async () => {
    temporaryRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "pdf-tools-materialize-")),
    );
    pdfPath = path.join(temporaryRoot, "evicted.pdf");
    await fs.writeFile(pdfPath, expected);
  });

  afterEach(async () => {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  });

  const pathPolicy = canonicalPath => {
    if (canonicalPath !== temporaryRoot && !canonicalPath.startsWith(temporaryRoot + path.sep)) {
      throw new Error("Path is outside the test root.");
    }
  };

  it("reads the file again once when only its change time moved", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({ materializeOnOpens: [1] });
    const result = await readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });
    expect(result.bytes.equals(expected)).toBe(true);
    expect(result.canonicalPath).toBe(pdfPath);
    expect(state).toMatchObject({ materializations: 1, openCount: 2, closeCount: 2 });
  });

  it("hashes the file again once when only its change time moved", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({ materializeOnOpens: [1] });
    const result = await hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });
    expect(result.sha256).toBe(createHash("sha256").update(expected).digest("hex"));
    expect(state).toMatchObject({ materializations: 1, openCount: 2, closeCount: 2 });
  });

  it("preflights the file again once when only its change time moved", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({
      materializeOnOpens: [1],
      materializeAfter: "stat",
    });
    const result = await preflightBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });
    expect(result.sizeBytes).toBe(expected.length);
    expect(state).toMatchObject({ materializations: 1, openCount: 2, closeCount: 2 });
  });

  it("runs a consumer once, after the retry, when the change came before it", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({ materializeOnOpens: [1] });
    const seen = [];
    const value = await withBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }, async source => {
      seen.push(source.bytes.toString("latin1"));
      return "accepted";
    });
    expect(value).toBe("accepted");
    expect(seen).toEqual([expected.toString("latin1")]);
    expect(state).toMatchObject({ materializations: 1, openCount: 2, closeCount: 2 });
  });

  it("fails closed when the change time moves again on the retry", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({ materializeOnOpens: [1, 2] });
    await expect(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    })).rejects.toMatchObject({ code: "PDF_CHANGED_DURING_READ", message: CHANGED_MESSAGE });
    expect(state).toMatchObject({ materializations: 2, openCount: 2, closeCount: 2 });
  });

  it("does not repeat a consumer that already started when the change time moves", async () => {
    const { fileSystem, state } = createMaterializingFileSystem();
    let calls = 0;
    await expect(withBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }, async () => {
      calls += 1;
      fileSystem.materialize();
      return "must-not-be-accepted";
    })).rejects.toMatchObject({ code: "PDF_CHANGED_DURING_READ" });
    expect(calls).toBe(1);
    expect(state).toMatchObject({ openCount: 1, closeCount: 1 });
  });

  it("refuses a retry that would reach a different file at the same path", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({
      materializeOnOpens: [1],
      // The retry's first realpath: swap a different file in under the path.
      beforeRealpath: async count => {
        if (count !== 2) return;
        const replacement = path.join(temporaryRoot, "replacement.pdf");
        await fs.writeFile(replacement, expected);
        await fs.rename(replacement, pdfPath);
      },
    });
    await expect(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    })).rejects.toMatchObject({ code: "PDF_CHANGED_DURING_READ" });
    expect(state).toMatchObject({ materializations: 1, openCount: 1, closeCount: 1 });
  });

  it("downloads a placeholder before binding its identity", async () => {
    // Without the download first, the read would see the modification time
    // move mid-read, which no retry may absorb.
    const { fileSystem, state } = createMaterializingFileSystem({ placeholder: true });
    const result = await readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });
    expect(result.bytes.equals(expected)).toBe(true);
    expect(state).toMatchObject({ downloads: 1, openCount: 2, closeCount: 2 });
  });

  it("downloads a placeholder before hashing it or running a consumer", async () => {
    const hashing = createMaterializingFileSystem({ placeholder: true });
    const hashed = await hashBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem: hashing.fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });
    expect(hashed.sha256).toBe(createHash("sha256").update(expected).digest("hex"));
    expect(hashing.state).toMatchObject({ downloads: 1, openCount: 2 });

    const consuming = createMaterializingFileSystem({ placeholder: true });
    let calls = 0;
    await withBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem: consuming.fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    }, async source => {
      calls += 1;
      expect(source.bytes.equals(expected)).toBe(true);
    });
    expect(calls).toBe(1);
    expect(consuming.state).toMatchObject({ downloads: 1, openCount: 2 });
  });

  it("refuses a placeholder that a different file replaces as it downloads", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({
      placeholder: true,
      afterDownload: async () => {
        const replacement = path.join(temporaryRoot, "replacement.pdf");
        await fs.writeFile(replacement, expected);
        await fs.rename(replacement, pdfPath);
      },
    });
    await expect(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    })).rejects.toMatchObject({ code: "PDF_CHANGED_DURING_READ" });
    expect(state).toMatchObject({ downloads: 1, openCount: 1, closeCount: 1 });
  });

  it("refuses an oversized placeholder without downloading it", async () => {
    const { fileSystem, state } = createMaterializingFileSystem({ placeholder: true });
    await expect(readBoundedPdfFileSafely(pdfPath, 3, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    })).rejects.toThrow("read_pdf_layout accepts source PDFs up to 250 MiB.");
    expect(state).toMatchObject({ downloads: 0, openCount: 0 });
  });

  it("reads an ordinary file without a download step", async () => {
    const { fileSystem, state } = createMaterializingFileSystem();
    await readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    });
    expect(state).toMatchObject({ downloads: 0, openCount: 1 });
  });

  it("does not retry a change to anything but the change time", async () => {
    const { fileSystem } = createMaterializingFileSystem();
    let opens = 0;
    const counting = {
      ...fileSystem,
      async open(filePath, flags) {
        opens += 1;
        const handle = await fileSystem.open(filePath, flags);
        return {
          ...handle,
          async read(...args) {
            const result = await handle.read(...args);
            if (opens === 1) await fs.utimes(pdfPath, new Date("2040-01-02T03:04:05Z"), new Date("2040-01-02T03:04:05Z"));
            return result;
          },
        };
      },
    };
    await expect(readBoundedPdfFileSafely(pdfPath, 1024, {
      fileSystem: counting,
      constants: fsConstants,
      assertPathAllowed: pathPolicy,
    })).rejects.toMatchObject({ code: "PDF_CHANGED_DURING_READ" });
    expect(opens).toBe(1);
  });
});

describe("merge PDF input allocation budget", () => {
  const TEST_MAX_FILE_BYTES = 250;
  const TEST_MAX_TOTAL_BYTES = 500;

  function budgetedReader(sizes, calls) {
    let index = 0;
    return async (resolvedPath, maxBytes, createSizeLimitError) => {
      const sizeBytes = sizes[index];
      index += 1;
      calls.push({ resolvedPath, maxBytes });
      if (sizeBytes > maxBytes) throw createSizeLimitError();
      return { resolvedPath, sizeBytes, pdfBytes: Buffer.alloc(sizeBytes) };
    };
  }

  it("preflights every present input and rejects aggregate excess before any allocating reader runs", async () => {
    const calls = [];
    await expect(preflightPdfMutationInputsWithinMergeLimit(
      ["first.pdf", "temporarily-missing.pdf", "second.pdf"],
      {
        maxFileBytes: TEST_MAX_FILE_BYTES,
        maxTotalBytes: TEST_MAX_TOTAL_BYTES,
        async preflightInput(resolvedPath, maxBytes, createSizeLimitError) {
          calls.push({ resolvedPath, maxBytes });
          if (resolvedPath === "temporarily-missing.pdf") return null;
          const sizeBytes = resolvedPath === "first.pdf" ? 251 : 250;
          if (sizeBytes > maxBytes) throw createSizeLimitError();
          return { sizeBytes };
        },
      },
    )).rejects.toMatchObject({
      code: "PDF_INPUT_TOO_LARGE",
      message: PDF_MUTATION_FILE_LIMIT_MESSAGE,
    });
    expect(calls).toEqual([
      { resolvedPath: "first.pdf", maxBytes: TEST_MAX_FILE_BYTES },
    ]);

    calls.length = 0;
    await expect(preflightPdfMutationInputsWithinMergeLimit(
      ["first.pdf", "temporarily-missing.pdf", "second.pdf", "excess.pdf"],
      {
        maxFileBytes: TEST_MAX_FILE_BYTES,
        maxTotalBytes: TEST_MAX_TOTAL_BYTES,
        async preflightInput(resolvedPath, maxBytes) {
          calls.push({ resolvedPath, maxBytes });
          if (resolvedPath === "temporarily-missing.pdf") return null;
          return { sizeBytes: resolvedPath === "excess.pdf" ? 1 : 250 };
        },
      },
    )).rejects.toMatchObject({
      code: "PDF_MERGE_INPUTS_TOO_LARGE",
      message: PDF_MERGE_AGGREGATE_LIMIT_MESSAGE,
    });
    expect(calls.map(call => call.resolvedPath)).toEqual([
      "first.pdf",
      "temporarily-missing.pdf",
      "second.pdf",
      "excess.pdf",
    ]);
  });

  it("allows the exact 250 MiB per-file and 500 MiB aggregate boundaries", async () => {
    expect(PDF_MUTATION_MAX_FILE_BYTES).toBe(250 * 1024 * 1024);
    expect(PDF_MERGE_MAX_TOTAL_BYTES).toBe(500 * 1024 * 1024);
    const calls = [];
    const result = await readPdfMutationInputsWithinMergeLimit(["first.pdf", "second.pdf"], {
      readInput: budgetedReader(
        [TEST_MAX_FILE_BYTES, TEST_MAX_FILE_BYTES],
        calls,
      ),
      maxFileBytes: TEST_MAX_FILE_BYTES,
      maxTotalBytes: TEST_MAX_TOTAL_BYTES,
    });
    expect(result.totalSizeBytes).toBe(TEST_MAX_TOTAL_BYTES);
    expect(result.inputs).toHaveLength(2);
    expect(calls).toEqual([
      { resolvedPath: "first.pdf", maxBytes: TEST_MAX_FILE_BYTES },
      { resolvedPath: "second.pdf", maxBytes: TEST_MAX_FILE_BYTES },
    ]);
  });

  it("rejects 250 MiB plus one byte with the per-file resource error", async () => {
    await expect(readPdfMutationInputsWithinMergeLimit(["oversize.pdf"], {
      readInput: budgetedReader([TEST_MAX_FILE_BYTES + 1], []),
      maxFileBytes: TEST_MAX_FILE_BYTES,
      maxTotalBytes: TEST_MAX_TOTAL_BYTES,
    })).rejects.toMatchObject({
      code: "PDF_INPUT_TOO_LARGE",
      message: PDF_MUTATION_FILE_LIMIT_MESSAGE,
    });
  });

  it("passes only the remaining aggregate budget to the reader before rejecting 500 MiB plus one byte", async () => {
    const calls = [];
    await expect(readPdfMutationInputsWithinMergeLimit(
      ["first.pdf", "second.pdf", "one-byte-too-many.pdf"],
      {
        readInput: budgetedReader(
          [TEST_MAX_FILE_BYTES, TEST_MAX_FILE_BYTES, 1],
          calls,
        ),
        maxFileBytes: TEST_MAX_FILE_BYTES,
        maxTotalBytes: TEST_MAX_TOTAL_BYTES,
      },
    )).rejects.toMatchObject({
      code: "PDF_MERGE_INPUTS_TOO_LARGE",
      message: PDF_MERGE_AGGREGATE_LIMIT_MESSAGE,
    });
    expect(calls).toEqual([
      { resolvedPath: "first.pdf", maxBytes: TEST_MAX_FILE_BYTES },
      { resolvedPath: "second.pdf", maxBytes: TEST_MAX_FILE_BYTES },
      { resolvedPath: "one-byte-too-many.pdf", maxBytes: 0 },
    ]);
  });

  it("uses the exact remaining allowance when the aggregate is tighter than the per-file limit", async () => {
    const calls = [];
    const firstSize = TEST_MAX_FILE_BYTES;
    const secondSize = TEST_MAX_FILE_BYTES - 10;
    const result = await readPdfMutationInputsWithinMergeLimit(
      ["first.pdf", "second.pdf", "final.pdf"],
      {
        readInput: budgetedReader([firstSize, secondSize, 10], calls),
        maxFileBytes: TEST_MAX_FILE_BYTES,
        maxTotalBytes: TEST_MAX_TOTAL_BYTES,
      },
    );
    expect(result.totalSizeBytes).toBe(TEST_MAX_TOTAL_BYTES);
    expect(calls.at(-1)).toEqual({ resolvedPath: "final.pdf", maxBytes: 10 });
  });
});
