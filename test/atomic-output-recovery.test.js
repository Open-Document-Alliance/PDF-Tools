import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { recoverPdfOutputTransactions, traceRecoveryNotices, writePdfOutputAtomic, writePdfOutputsAtomic } from "../server/helpers.js";
import {
  assertCanonicalRecoveryDirectory,
  bindCanonicalRecoveryDirectory,
} from "../server/bounded-pdf-file.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CRASH_CHILD = path.join(REPO_ROOT, "test", "helpers", "atomic-output-crash-child.mjs");
const LOCK_HOLDER = path.join(REPO_ROOT, "test", "helpers", "atomic-output-lock-holder.mjs");
const PRECOMMIT_TRANSITIONS = [
  "lock_acquired",
  "journal_staging",
  "stage_0",
  "stage_1",
  "journal_prepared",
  "journal_activating",
  "rollback_0",
  "activate_0",
  "rollback_1",
  "activate_1",
  "activation_synced",
  "activation_verified",
];
const COMMITTED_TRANSITIONS = [
  "journal_committed",
  "stage_removed_0",
  "rollback_removed_0",
  "stage_removed_1",
  "rollback_removed_1",
  "journal_removed",
];
const tempDirectories = [];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function expectedIdentityForBytes(targetPath, value) {
  const bytes = Buffer.from(value);
  return {
    canonicalPath: path.join(await fs.realpath(path.dirname(targetPath)), path.basename(targetPath)),
    sizeBytes: bytes.length,
    sha256: sha256(bytes),
  };
}

async function makeTransactionDirectory(label) {
  const directoryPath = await createTestTempDirectory(REPO_ROOT, `atomic-recovery-${label.replaceAll("_", "-")}`);
  tempDirectories.push(directoryPath);
  await fs.writeFile(path.join(directoryPath, "first.pdf"), "first original");
  await fs.writeFile(path.join(directoryPath, "second.pdf"), "second original");
  return directoryPath;
}

async function runCrashChild(directoryPath, transition) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CRASH_CHILD, directoryPath, transition], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderr = [];
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({
      code,
      signal,
      stderr: Buffer.concat(stderr).toString("utf8"),
    }));
  });
}

async function startLockHolder(directoryPath) {
  const child = spawn(process.execPath, [LOCK_HOLDER, directoryPath], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for transaction lock holder")), 10_000);
    child.once("error", reject);
    child.stdout.on("data", chunk => {
      output += chunk.toString("utf8");
      if (output.includes("READY\n")) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  return child;
}

async function stopChildAbruptly(child) {
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  child.kill("SIGKILL");
  return await closed;
}

async function exitedProcessId() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return pid;
}

async function expectNoTransactionArtifacts(directoryPath) {
  const names = await fs.readdir(directoryPath);
  expect(names.filter(name => name.startsWith(".pdf-tools-")).sort()).toEqual([]);
}

async function snapshotDirectoryTree(directoryPath, relativePath = "") {
  const entries = await fs.readdir(path.join(directoryPath, relativePath), { withFileTypes: true });
  const snapshot = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const entryRelativePath = path.join(relativePath, entry.name);
    if (entry.isDirectory()) {
      snapshot.push({ path: entryRelativePath, type: "directory" });
      snapshot.push(...await snapshotDirectoryTree(directoryPath, entryRelativePath));
    } else if (entry.isSymbolicLink()) {
      snapshot.push({
        path: entryRelativePath,
        type: "symlink",
        target: await fs.readlink(path.join(directoryPath, entryRelativePath)),
      });
    } else {
      snapshot.push({
        path: entryRelativePath,
        type: "file",
        sha256: sha256(await fs.readFile(path.join(directoryPath, entryRelativePath))),
      });
    }
  }
  return snapshot;
}

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map(removeTestTempDirectory));
});

describe("durable PDF output transaction recovery", () => {
  for (const transition of PRECOMMIT_TRANSITIONS) {
    it(`restores the exact prior set after termination at ${transition}`, async () => {
      const directoryPath = await makeTransactionDirectory(transition);
      const child = await runCrashChild(directoryPath, transition);
      expect(child).toMatchObject({ code: 86, signal: null, stderr: "" });

      const recovered = await recoverPdfOutputTransactions(directoryPath);
      expect(recovered).toHaveLength(transition === "lock_acquired" ? 0 : 1);
      await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8")).resolves.toBe("first original");
      await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
      await expectNoTransactionArtifacts(directoryPath);
      await expect(recoverPdfOutputTransactions(directoryPath)).resolves.toEqual([]);
    }, 30_000);
  }

  for (const transition of COMMITTED_TRANSITIONS) {
    it(`finishes the exact new set after termination at ${transition}`, async () => {
      const directoryPath = await makeTransactionDirectory(transition);
      const child = await runCrashChild(directoryPath, transition);
      expect(child).toMatchObject({ code: 86, signal: null, stderr: "" });

      await recoverPdfOutputTransactions(directoryPath);
      await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8")).resolves.toBe("first replacement");
      await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second replacement");
      await expectNoTransactionArtifacts(directoryPath);
      await expect(recoverPdfOutputTransactions(directoryPath)).resolves.toEqual([]);
    }, 30_000);
  }

  it("rejects a symlinked journal without touching its target", async () => {
    const directoryPath = await makeTransactionDirectory("symlink-journal");
    const externalPath = path.join(directoryPath, "external.json");
    const journalPath = path.join(directoryPath, `.pdf-tools-${"a".repeat(64)}-transaction.json`);
    await fs.writeFile(externalPath, "external bytes");
    await fs.symlink(externalPath, journalPath);

    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_ARTIFACT_INVALID",
    });
    await expect(fs.readFile(externalPath, "utf8")).resolves.toBe("external bytes");
    await expect(fs.readlink(journalPath)).resolves.toBe(externalPath);
  });

  it("binds recovered journal bytes to the exact pathname inode opened for reading", async () => {
    const directoryPath = await makeTransactionDirectory("journal-descriptor-binding");
    expect((await runCrashChild(directoryPath, "journal_prepared")).code).toBe(86);
    const journalName = (await fs.readdir(directoryPath))
      .find(name => name.endsWith("-transaction.json"));
    const journalPath = path.join(directoryPath, journalName);
    const alternatePath = path.join(directoryPath, "alternate-journal.json");
    await fs.copyFile(journalPath, alternatePath);
    await fs.chmod(alternatePath, 0o600);
    const withoutOutputLock = snapshot => snapshot.filter(
      entry => !entry.path.startsWith(".pdf-tools-output-transaction.lock"),
    );
    const before = withoutOutputLock(await snapshotDirectoryTree(directoryPath));
    let substituted = false;
    const substitutingFs = new Proxy(fs, {
      get(target, property) {
        if (property !== "open") return target[property];
        return async (openedPath, ...args) => {
          if (substituted || openedPath !== journalPath) {
            return await fs.open(openedPath, ...args);
          }
          substituted = true;
          return await fs.open(alternatePath, ...args);
        };
      },
    });

    await expect(recoverPdfOutputTransactions(directoryPath, {
      fsOps: substitutingFs,
    })).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_JOURNAL_CHANGED",
    });

    expect(substituted).toBe(true);
    expect(withoutOutputLock(await snapshotDirectoryTree(directoryPath))).toEqual(before);
  });

  const guardedSwapPhases = [
    "recovery_entry",
    "before_lock_candidate_create",
    "before_lock_owner_create",
    "before_lock_publish",
    "before_artifact_removal",
    "before_artifact_unlink",
    "before_stale_lock_rename",
    "before_stale_lock_rename_commit",
    "before_lock_directory_removal",
    "before_rollback_restore",
  ];
  for (const swapPhase of guardedSwapPhases) {
    it.runIf(process.platform !== "win32")(
      `rejects a directory swap at ${swapPhase} without mutating the substituted tree`,
      async () => {
        const directoryPath = await makeTransactionDirectory(`bound-${swapPhase}`);
        expect((await runCrashChild(directoryPath, "activate_0")).code).toBe(86);
        const binding = await bindCanonicalRecoveryDirectory(directoryPath, {
          assertPathAllowed() {},
        });
        const movedDirectory = `${directoryPath}-bound`;
        const substitutedDirectory = await createTestTempDirectory(
          REPO_ROOT,
          `atomic-recovery-substituted-${swapPhase.replaceAll("_", "-")}`,
        );
        tempDirectories.push(movedDirectory, substitutedDirectory);
        await fs.cp(directoryPath, substitutedDirectory, { recursive: true });
        const substitutedBefore = await snapshotDirectoryTree(substitutedDirectory);
        let swapped = false;

        const swapDirectory = async () => {
          if (swapped) return;
          await fs.rename(directoryPath, movedDirectory);
          await fs.symlink(substitutedDirectory, directoryPath);
          swapped = true;
        };
        await expect(recoverPdfOutputTransactions(directoryPath, {
          recoveryDirectoryBinding: binding,
          assertRecoveryDirectoryBinding: async (currentBinding, phase) => {
            if (phase === swapPhase) await swapDirectory();
            await assertCanonicalRecoveryDirectory(currentBinding, {
              assertPathAllowed() {},
            });
          },
        })).rejects.toMatchObject({
          code: "PDF_RECOVERY_DIRECTORY_CHANGED",
        });

        expect(swapped).toBe(true);
        expect(await snapshotDirectoryTree(substitutedDirectory)).toEqual(substitutedBefore);
        await fs.unlink(directoryPath);
        await fs.rename(movedDirectory, directoryPath);

        for (const name of await fs.readdir(directoryPath)) {
          if (name.startsWith(".pdf-tools-output-transaction.lock")) {
            await fs.rm(path.join(directoryPath, name), { recursive: true, force: true });
          }
        }
        await recoverPdfOutputTransactions(directoryPath);
        await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8"))
          .resolves.toBe("first original");
        await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8"))
          .resolves.toBe("second original");
        await expectNoTransactionArtifacts(directoryPath);
      },
      30_000,
    );
  }

  it("revalidates artifact identity before every unlink retry", async () => {
    const directoryPath = await makeTransactionDirectory("unlink-retry-identity");
    expect((await runCrashChild(directoryPath, "journal_prepared")).code).toBe(86);
    let substitutedPath = null;
    const retryingFs = new Proxy(fs, {
      get(target, property) {
        if (property !== "unlink") return target[property];
        return async artifactPath => {
          if (!substitutedPath && artifactPath.endsWith("-stage")) {
            substitutedPath = artifactPath;
            await fs.unlink(artifactPath);
            await fs.writeFile(artifactPath, "unowned replacement", { mode: 0o600 });
            const error = new Error("injected retryable unlink failure");
            error.code = "EBUSY";
            throw error;
          }
          return await fs.unlink(artifactPath);
        };
      },
    });

    await expect(recoverPdfOutputTransactions(directoryPath, {
      fsOps: retryingFs,
    })).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_RECOVERY_CONFLICT",
    });
    expect(substitutedPath).not.toBeNull();
    await expect(fs.readFile(substitutedPath, "utf8")).resolves.toBe("unowned replacement");
  });

  it("serializes same-directory writers and reclaims a dead process lock", async () => {
    const directoryPath = await makeTransactionDirectory("directory-lock");
    const holder = await startLockHolder(directoryPath);

    await expect(writePdfOutputAtomic(
      path.join(directoryPath, "competing.pdf"),
      Buffer.from("competing bytes"),
    )).rejects.toMatchObject({ code: "ATOMIC_OUTPUT_CONCURRENT" });

    const stopped = await stopChildAbruptly(holder);
    expect(stopped.signal).toBe("SIGKILL");
    await recoverPdfOutputTransactions(directoryPath);
    await expectNoTransactionArtifacts(directoryPath);

    await writePdfOutputAtomic(
      path.join(directoryPath, "competing.pdf"),
      Buffer.from("competing bytes"),
    );
    await expect(fs.readFile(path.join(directoryPath, "competing.pdf"), "utf8")).resolves.toBe("competing bytes");
    await expectNoTransactionArtifacts(directoryPath);
  }, 30_000);

  it("runs the pre-transaction guard after recovery while holding the directory lock", async () => {
    const directoryPath = await makeTransactionDirectory("guard-after-recovery");
    const child = await runCrashChild(directoryPath, "activate_0");
    expect(child.code).toBe(86);

    const guardError = new Error("guard observed recovered inputs");
    guardError.code = "TEST_RECOVERY_GUARD";
    await expect(writePdfOutputAtomic(
      path.join(directoryPath, "first.pdf"),
      Buffer.from("must not commit"),
      {
        overwrite: true,
        expectedExistingIdentity: await expectedIdentityForBytes(
          path.join(directoryPath, "first.pdf"),
          "first original",
        ),
        async beforeTransaction() {
          await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8")).resolves.toBe("first original");
          await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
          throw guardError;
        },
      },
    )).rejects.toBe(guardError);

    await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8")).resolves.toBe("first original");
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
    await expectNoTransactionArtifacts(directoryPath);
  }, 30_000);

  it("recovers all-new and mixed output sets on both sides of commit", async () => {
    const allNewPrecommit = await makeTransactionDirectory("all-new-precommit");
    await fs.unlink(path.join(allNewPrecommit, "first.pdf"));
    await fs.unlink(path.join(allNewPrecommit, "second.pdf"));
    expect((await runCrashChild(allNewPrecommit, "activate_0")).code).toBe(86);
    await recoverPdfOutputTransactions(allNewPrecommit);
    await expect(fs.stat(path.join(allNewPrecommit, "first.pdf"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(allNewPrecommit, "second.pdf"))).rejects.toMatchObject({ code: "ENOENT" });
    await expectNoTransactionArtifacts(allNewPrecommit);

    const mixedPrecommit = await makeTransactionDirectory("mixed-precommit");
    await fs.unlink(path.join(mixedPrecommit, "second.pdf"));
    expect((await runCrashChild(mixedPrecommit, "activate_1")).code).toBe(86);
    await recoverPdfOutputTransactions(mixedPrecommit);
    await expect(fs.readFile(path.join(mixedPrecommit, "first.pdf"), "utf8")).resolves.toBe("first original");
    await expect(fs.stat(path.join(mixedPrecommit, "second.pdf"))).rejects.toMatchObject({ code: "ENOENT" });
    await expectNoTransactionArtifacts(mixedPrecommit);

    const allNewCommitted = await makeTransactionDirectory("all-new-committed");
    await fs.unlink(path.join(allNewCommitted, "first.pdf"));
    await fs.unlink(path.join(allNewCommitted, "second.pdf"));
    expect((await runCrashChild(allNewCommitted, "journal_committed")).code).toBe(86);
    await recoverPdfOutputTransactions(allNewCommitted);
    await expect(fs.readFile(path.join(allNewCommitted, "first.pdf"), "utf8")).resolves.toBe("first replacement");
    await expect(fs.readFile(path.join(allNewCommitted, "second.pdf"), "utf8")).resolves.toBe("second replacement");
    await expectNoTransactionArtifacts(allNewCommitted);
  }, 30_000);

  it("recovers a legacy v1 activating journal whose activated stage was renamed away", async () => {
    const directoryPath = await makeTransactionDirectory("legacy-v1-activating");
    expect((await runCrashChild(directoryPath, "activate_0")).code).toBe(86);
    const journalName = (await fs.readdir(directoryPath)).find(name => name.endsWith("-transaction.json"));
    expect(journalName).toEqual(expect.any(String));
    const journalPath = path.join(directoryPath, journalName);
    const envelope = JSON.parse(await fs.readFile(journalPath, "utf8"));
    envelope.payload.schema_version = 1;
    for (const entry of envelope.payload.entries) delete entry.stage_identity;
    envelope.payload_sha256 = sha256(JSON.stringify(envelope.payload));
    await fs.unlink(path.join(directoryPath, envelope.payload.entries[0].stage));
    await fs.writeFile(journalPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });

    await recoverPdfOutputTransactions(directoryPath);
    await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8")).resolves.toBe("first original");
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
    await expectNoTransactionArtifacts(directoryPath);
  }, 30_000);

  it("preserves a different-inode same-byte target while recovering a v1 journal with its stage present", async () => {
    const directoryPath = await makeTransactionDirectory("legacy-v1-staged-identity");
    await fs.unlink(path.join(directoryPath, "first.pdf"));
    await fs.unlink(path.join(directoryPath, "second.pdf"));
    expect((await runCrashChild(directoryPath, "journal_activating")).code).toBe(86);
    const journalName = (await fs.readdir(directoryPath)).find(name => name.endsWith("-transaction.json"));
    expect(journalName).toEqual(expect.any(String));
    const journalPath = path.join(directoryPath, journalName);
    const envelope = JSON.parse(await fs.readFile(journalPath, "utf8"));
    envelope.payload.schema_version = 1;
    for (const entry of envelope.payload.entries) delete entry.stage_identity;
    envelope.payload_sha256 = sha256(JSON.stringify(envelope.payload));
    await fs.writeFile(journalPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });

    const targetPath = path.join(directoryPath, "first.pdf");
    await fs.writeFile(targetPath, "first replacement");
    const externalStats = await fs.lstat(targetPath);
    await recoverPdfOutputTransactions(directoryPath);

    await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("first replacement");
    const retainedStats = await fs.lstat(targetPath);
    expect({ dev: retainedStats.dev, ino: retainedStats.ino }).toEqual({
      dev: externalStats.dev,
      ino: externalStats.ino,
    });
    await expect(fs.stat(path.join(directoryPath, "second.pdf"))).rejects.toMatchObject({ code: "ENOENT" });
    await expectNoTransactionArtifacts(directoryPath);
  }, 30_000);

  it("cleans an incomplete dead-process output-lock candidate", async () => {
    const directoryPath = await makeTransactionDirectory("partial-lock-candidate");
    const deadPid = await exitedProcessId();
    const candidatePath = path.join(
      directoryPath,
      `.pdf-tools-output-transaction.lock.candidate-${deadPid}-00000000-0000-4000-8000-000000000000`,
    );
    await fs.mkdir(candidatePath, { mode: 0o700 });
    await fs.writeFile(path.join(candidatePath, "owner.json"), "{", { mode: 0o600 });

    await expect(recoverPdfOutputTransactions(directoryPath)).resolves.toEqual([]);
    await expectNoTransactionArtifacts(directoryPath);
  });

  it("rejects both stale and re-signed path traversal without touching outside files", async () => {
    const directoryPath = await makeTransactionDirectory("forged-path");
    const child = await runCrashChild(directoryPath, "journal_prepared");
    expect(child.code).toBe(86);
    const journalName = (await fs.readdir(directoryPath)).find(name => name.endsWith("-transaction.json"));
    const journalPath = path.join(directoryPath, journalName);
    const outsidePath = `${directoryPath}-outside.pdf`;
    await fs.writeFile(outsidePath, "outside bytes");
    tempDirectories.push(outsidePath);

    const envelope = JSON.parse(await fs.readFile(journalPath, "utf8"));
    envelope.payload.entries[0].target = `../${path.basename(outsidePath)}`;
    await fs.writeFile(journalPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_JOURNAL_DIGEST_INVALID",
    });
    await expect(fs.readFile(outsidePath, "utf8")).resolves.toBe("outside bytes");

    envelope.payload_sha256 = sha256(JSON.stringify(envelope.payload));
    await fs.writeFile(journalPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_JOURNAL_PATH_INVALID",
    });
    await expect(fs.readFile(outsidePath, "utf8")).resolves.toBe("outside bytes");

    envelope.payload.entries[0].target = ".PDF-TOOLS-forged.pdf";
    envelope.payload_sha256 = sha256(JSON.stringify(envelope.payload));
    await fs.writeFile(journalPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_JOURNAL_PATH_INVALID",
    });
  });

  it("rejects a re-signed journal with portable target aliases", async () => {
    const directoryPath = await makeTransactionDirectory("journal-target-alias");
    expect((await runCrashChild(directoryPath, "journal_prepared")).code).toBe(86);
    const journalName = (await fs.readdir(directoryPath)).find(name => name.endsWith("-transaction.json"));
    const journalPath = path.join(directoryPath, journalName);
    const envelope = JSON.parse(await fs.readFile(journalPath, "utf8"));
    envelope.payload.entries[1].target = envelope.payload.entries[0].target.toUpperCase();
    envelope.payload_sha256 = sha256(JSON.stringify(envelope.payload));
    await fs.writeFile(journalPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });

    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_JOURNAL_PATH_INVALID",
    });
  });

  it("rejects a symlinked stage without following or deleting its target", async () => {
    const directoryPath = await makeTransactionDirectory("symlink-stage");
    const child = await runCrashChild(directoryPath, "journal_prepared");
    expect(child.code).toBe(86);
    const journalName = (await fs.readdir(directoryPath)).find(name => name.endsWith("-transaction.json"));
    const envelope = JSON.parse(await fs.readFile(path.join(directoryPath, journalName), "utf8"));
    const stagePath = path.join(directoryPath, envelope.payload.entries[0].stage);
    const externalPath = `${directoryPath}-external-stage.pdf`;
    tempDirectories.push(externalPath);
    await fs.writeFile(externalPath, "external stage bytes");
    await fs.unlink(stagePath);
    await fs.symlink(externalPath, stagePath);

    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_ARTIFACT_INVALID",
    });
    await expect(fs.readFile(externalPath, "utf8")).resolves.toBe("external stage bytes");
    await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8")).resolves.toBe("first original");
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
  });

  // Another program writing the target after the original was moved into
  // rollback protection leaves a transaction whose outcome is ambiguous. It is
  // set aside, keeping that program's file and the original's rollback, so it
  // never blocks the next write to the folder.
  it("sets aside a transaction made ambiguous by another writer, and later writes proceed", async () => {
    const directoryPath = await makeTransactionDirectory("ambiguous-in-flight");
    const firstPath = path.join(directoryPath, "first.pdf");
    await expect(writePdfOutputAtomic(firstPath, Buffer.from("first replacement"), {
      overwrite: true,
      expectedExistingIdentity: await expectedIdentityForBytes(firstPath, "first original"),
      async onTransition(observed) {
        if (observed === "rollback_0") await fs.writeFile(firstPath, "another program's bytes");
      },
    })).rejects.toThrow(/ATOMIC_OUTPUT_SET_ASIDE: .*first\.pdf exactly, because another program changed or replaced it while it was being written, so it left that file as it is now\. Its previous version is kept in .*-0-rollback; to go back to it, copy that file over .*first\.pdf\./);
    await expect(fs.readFile(firstPath, "utf8")).resolves.toBe("another program's bytes");
    const names = await fs.readdir(directoryPath);
    expect(names.filter(name => name.endsWith("-transaction.json"))).toEqual([]);
    expect(names.filter(name => name.endsWith("-unresolved.json"))).toHaveLength(1);
    expect(names.filter(name => name.endsWith("-stage"))).toEqual([]);
    const rollback = names.find(name => name.endsWith("-rollback"));
    await expect(fs.readFile(path.join(directoryPath, rollback), "utf8")).resolves.toBe("first original");

    await writePdfOutputAtomic(path.join(directoryPath, "third.pdf"), Buffer.from("third"));
    await writePdfOutputAtomic(firstPath, Buffer.from("first replacement"), {
      overwrite: true,
      expectedExistingIdentity: await expectedIdentityForBytes(firstPath, "another program's bytes"),
    });
    await expect(fs.readFile(firstPath, "utf8")).resolves.toBe("first replacement");
    await expect(recoverPdfOutputTransactions(directoryPath)).resolves.toEqual([]);
  });

  it("sets aside a stale ambiguous transaction on the next write, and leaves strict recovery strict", async () => {
    const directoryPath = await makeTransactionDirectory("ambiguous-stale");
    expect((await runCrashChild(directoryPath, "rollback_0")).code).toBe(86);
    const firstPath = path.join(directoryPath, "first.pdf");
    await fs.writeFile(firstPath, "another program's bytes");
    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_RECOVERY_CONFLICT",
    });

    const { notices } = await traceRecoveryNotices(() => writePdfOutputAtomic(path.join(directoryPath, "third.pdf"), Buffer.from("third")));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/first\.pdf exactly, .* left that file as it is now\. Its previous version is kept in .*-0-rollback; to go back to it, copy that file over .*first\.pdf\./);
    await expect(fs.readFile(firstPath, "utf8")).resolves.toBe("another program's bytes");
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
    const names = await fs.readdir(directoryPath);
    expect(names.filter(name => name.endsWith("-transaction.json"))).toEqual([]);
    expect(names.filter(name => name.endsWith("-unresolved.json"))).toHaveLength(1);
    expect(names.filter(name => name.endsWith("-stage"))).toEqual([]);
    const rollback = names.find(name => name.endsWith("-rollback"));
    await expect(fs.readFile(path.join(directoryPath, rollback), "utf8")).resolves.toBe("first original");
    await expect(recoverPdfOutputTransactions(directoryPath)).resolves.toEqual([]);
  });

  it("in a batch, puts back every target it can and names only the one it cannot", async () => {
    const directoryPath = await makeTransactionDirectory("batch-partial");
    const first = path.join(directoryPath, "first.pdf");
    const second = path.join(directoryPath, "second.pdf");
    await fs.chmod(second, 0o600);
    const error = await writePdfOutputsAtomic([
      { targetPath: first, bytes: Buffer.from("first replacement"), overwrite: true, expectedExistingIdentity: await expectedIdentityForBytes(first, "first original") },
      { targetPath: second, bytes: Buffer.from("second replacement"), overwrite: true, expectedExistingIdentity: await expectedIdentityForBytes(second, "second original") },
    ], {
      async onTransition(observed) {
        if (observed === "activate_0") await fs.chmod(second, 0o644);
      },
    }).catch(caught => caught);
    expect(error.code).toBe("ATOMIC_OUTPUT_SET_ASIDE");
    expect(error.message).toContain(`a write to ${second} exactly`);
    expect(error.message).not.toContain(first);
    await expect(fs.readFile(first, "utf8")).resolves.toBe("first original");
    await expect(fs.readFile(second, "utf8")).resolves.toBe("second original");
    await writePdfOutputAtomic(path.join(directoryPath, "third.pdf"), Buffer.from("third"));
  });

  it("puts back an output whose permissions changed after a crash during activation, and keeps saving", async () => {
    const directoryPath = await makeTransactionDirectory("crash-chmod");
    expect((await runCrashChild(directoryPath, "activate_0")).code).toBe(86);
    const first = path.join(directoryPath, "first.pdf");
    await expect(fs.readFile(first, "utf8")).resolves.toBe("first replacement");
    await fs.chmod(first, 0o644);
    const { notices } = await traceRecoveryNotices(() => writePdfOutputAtomic(path.join(directoryPath, "third.pdf"), Buffer.from("third")));
    expect(notices).toEqual([]);
    await expect(fs.readFile(first, "utf8")).resolves.toBe("first original");
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
    expect((await fs.readdir(directoryPath)).filter(name => name.startsWith(".pdf-tools-"))).toEqual([]);
  });

  it.each(["delete", "move"])("never puts an original back once its write committed (%s the output)", async mode => {
    const directoryPath = await makeTransactionDirectory(`committed-${mode}`);
    expect((await runCrashChild(directoryPath, "journal_committed")).code).toBe(86);
    const first = path.join(directoryPath, "first.pdf");
    await expect(fs.readFile(first, "utf8")).resolves.toBe("first replacement");
    if (mode === "delete") await fs.unlink(first);
    else await fs.rename(first, path.join(directoryPath, "moved.pdf"));
    const { notices } = await traceRecoveryNotices(() => writePdfOutputAtomic(path.join(directoryPath, "third.pdf"), Buffer.from("third")));
    await expect(fs.lstat(first)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second replacement");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/PDF Tools finished writing .*first\.pdf, but it was moved, changed or removed after PDF Tools wrote it, so it left things as they are now\. The version before that write is kept in .*-0-rollback\./);
    if (mode === "move") await expect(fs.readFile(path.join(directoryPath, "moved.pdf"), "utf8")).resolves.toBe("first replacement");
  });

  it("puts the original back when only the staged file is unusable and the name is free", async () => {
    const directoryPath = await makeTransactionDirectory("unusable-stage");
    expect((await runCrashChild(directoryPath, "rollback_0")).code).toBe(86);
    const names = await fs.readdir(directoryPath);
    await fs.chmod(path.join(directoryPath, names.find(name => name.endsWith("-0-stage"))), 0o644);
    await writePdfOutputAtomic(path.join(directoryPath, "third.pdf"), Buffer.from("third"));
    await expect(fs.readFile(path.join(directoryPath, "first.pdf"), "utf8")).resolves.toBe("first original");
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second original");
    expect((await fs.readdir(directoryPath)).filter(name => name.endsWith("-transaction.json"))).toEqual([]);
  });

  it("sets aside a stale ambiguous transaction when asked to, through the exported recovery", async () => {
    const directoryPath = await makeTransactionDirectory("ambiguous-exported");
    expect((await runCrashChild(directoryPath, "rollback_0")).code).toBe(86);
    await fs.writeFile(path.join(directoryPath, "first.pdf"), "another program's bytes");
    const [result] = await recoverPdfOutputTransactions(directoryPath, { setAsideUnresolved: true });
    expect(result).toMatchObject({ recovered_state: "set_aside" });
    expect(result.reason).toContain("Activated output is ambiguous");
    await expect(recoverPdfOutputTransactions(directoryPath)).resolves.toEqual([]);
  });

  it("rejects a symlinked rollback without following or deleting its target", async () => {
    const directoryPath = await makeTransactionDirectory("symlink-rollback");
    expect((await runCrashChild(directoryPath, "rollback_0")).code).toBe(86);
    const journalName = (await fs.readdir(directoryPath)).find(name => name.endsWith("-transaction.json"));
    const envelope = JSON.parse(await fs.readFile(path.join(directoryPath, journalName), "utf8"));
    const rollbackPath = path.join(directoryPath, envelope.payload.entries[0].rollback);
    const externalPath = `${directoryPath}-external-rollback.pdf`;
    tempDirectories.push(externalPath);
    await fs.writeFile(externalPath, "external rollback bytes");
    await fs.unlink(rollbackPath);
    await fs.symlink(externalPath, rollbackPath);

    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_ARTIFACT_INVALID",
    });
    await expect(fs.readFile(externalPath, "utf8")).resolves.toBe("external rollback bytes");
  });

  it("fails closed when a committed target is missing", async () => {
    const directoryPath = await makeTransactionDirectory("missing-committed");
    const child = await runCrashChild(directoryPath, "journal_committed");
    expect(child.code).toBe(86);
    await fs.unlink(path.join(directoryPath, "first.pdf"));

    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_RECOVERY_CONFLICT",
    });
    await expect(fs.readFile(path.join(directoryPath, "second.pdf"), "utf8")).resolves.toBe("second replacement");
    expect((await fs.readdir(directoryPath)).some(name => name.endsWith("-transaction.json"))).toBe(true);
  });

  it("rejects a committed same-byte different-inode target substitution", async () => {
    const directoryPath = await makeTransactionDirectory("committed-target-identity");
    expect((await runCrashChild(directoryPath, "journal_committed")).code).toBe(86);
    const targetPath = path.join(directoryPath, "first.pdf");
    await fs.unlink(targetPath);
    await fs.writeFile(targetPath, "first replacement");
    const substituted = await fs.lstat(targetPath);

    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_RECOVERY_CONFLICT",
    });
    const retained = await fs.lstat(targetPath);
    expect({ dev: retained.dev, ino: retained.ino }).toEqual({
      dev: substituted.dev,
      ino: substituted.ino,
    });
    await expect(fs.readFile(targetPath, "utf8")).resolves.toBe("first replacement");
  });

  it("rejects a re-signed v3 staging journal with digest and stage-identity nullness mismatch", async () => {
    const directoryPath = await makeTransactionDirectory("staging-nullness");
    expect((await runCrashChild(directoryPath, "stage_0")).code).toBe(86);
    const journalName = (await fs.readdir(directoryPath))
      .find(name => name.endsWith("-transaction.json"));
    const journalPath = path.join(directoryPath, journalName);
    const envelope = JSON.parse(await fs.readFile(journalPath, "utf8"));
    expect(envelope.payload.entries[0].new_sha256).toMatch(/^[a-f0-9]{64}$/);
    envelope.payload.entries[0].stage_identity = null;
    envelope.payload_sha256 = sha256(JSON.stringify(envelope.payload));
    await fs.writeFile(journalPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });

    await expect(recoverPdfOutputTransactions(directoryPath)).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_JOURNAL_INVALID",
    });
  });

  it("verifies the restored target after rollback rename before cleanup", async () => {
    const directoryPath = await makeTransactionDirectory("rollback-postcondition");
    expect((await runCrashChild(directoryPath, "activate_0")).code).toBe(86);
    const targetPath = path.join(directoryPath, "first.pdf");
    let substitutedIdentity = null;
    const replacingFs = new Proxy(fs, {
      get(target, property) {
        if (property !== "rename") return target[property];
        return async (from, to) => {
          await fs.rename(from, to);
          if (
            substitutedIdentity === null
            && from.endsWith("-rollback")
            && to === targetPath
          ) {
            await fs.unlink(to);
            await fs.writeFile(to, "first original");
            const stats = await fs.lstat(to);
            substitutedIdentity = { dev: stats.dev, ino: stats.ino };
          }
        };
      },
    });

    await expect(recoverPdfOutputTransactions(directoryPath, {
      fsOps: replacingFs,
    })).rejects.toMatchObject({
      code: "ATOMIC_OUTPUT_RECOVERY_CONFLICT",
    });
    const retained = await fs.lstat(targetPath);
    expect({ dev: retained.dev, ino: retained.ino }).toEqual(substitutedIdentity);
    expect((await fs.readdir(directoryPath))
      .some(name => name.endsWith("-transaction.json"))).toBe(true);
  });
});
