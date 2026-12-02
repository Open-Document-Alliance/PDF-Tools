// The plan a person approved (server/write-plan.js) is enforced where PDF
// Tools writes. That only holds if those writers are the only way to change a
// file. This test finds every fs call in server/ (and the share mirror) that
// can write, rename, copy, remove, truncate, link or change permissions, and
// open() with anything but a read flag, and requires each one to be listed
// below with the reason it is allowed. A new site fails until it is listed;
// a listed site that no longer exists fails too, so the list stays exact.
//
// Every site falls in one of two kinds:
// - PLAN WRITER: the atomic output transaction in helpers.js, which every
//   user-visible PDF, download, CSV and Markdown output passes through, and
//   which checks assertApprovedOutputs before it changes anything; and the
//   saved-signature write, which checks it itself.
// - PRIVATE STATE: PDF Tools' own folders (profiles, signatures, backups,
//   plugin data, OCR jobs, Lumin operations) and temporary directories it
//   creates for one operation. None of these is a document a person asked
//   PDF Tools to change.
// - OWN EMPTY FOLDER: rmdir of an empty folder the same call created, when a
//   cancel stops it before anything was written. rmdir cannot remove a file
//   or a folder that holds one.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fsWriteSites } from "./helpers/fs-write-sites.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PLAN_WRITER = "PLAN WRITER";
const PRIVATE_STATE = "PRIVATE STATE";
const OWN_EMPTY_FOLDER = "OWN EMPTY FOLDER";

// [file, function[case], call, count, kind, why]
const ALLOWED = [
  // helpers.js: the atomic output transaction (plan writer) and its sidecars.
  ["helpers.js", "writePdfOutputsAtomic", "rename", 1, PLAN_WRITER, "Moves an approved target aside to its rollback name; runs after assertApprovedOutputs."],
  ["helpers.js", "writePdfOutputsAtomic", "link", 2, PLAN_WRITER, "Publishes a staged output under its target name without overwriting; runs after assertApprovedOutputs."],
  ["helpers.js", "stageAtomicOutput", "open", 1, PLAN_WRITER, "Creates the transaction's own staging file (wx) beside the target."],
  ["helpers.js", "writeAtomicJournal", "open", 1, PLAN_WRITER, "Creates the transaction's journal file (wx) beside the target."],
  ["helpers.js", "writeAtomicJournal", "rename", 1, PLAN_WRITER, "Publishes the transaction's journal over its own previous version."],
  ["helpers.js", "recoverAtomicJournal", "rename", 1, PLAN_WRITER, "Puts back the original that an interrupted transaction moved aside, as its journal records."],
  ["helpers.js", "removeAtomicArtifact", "unlink", 1, PLAN_WRITER, "Removes the transaction's own staging, rollback or journal file after verifying its identity."],
  ["helpers.js", "acquireAtomicOutputDirectoryLock", "open", 1, PLAN_WRITER, "Creates the transaction's lock-owner file (wx) inside its own lock directory."],
  ["helpers.js", "acquireAtomicOutputDirectoryLock", "rename", 2, PLAN_WRITER, "Publishes or reclaims the transaction's own lock directory."],
  ["helpers.js", "removeOutputLockDirectory", "rmdir", 1, PLAN_WRITER, "Removes the transaction's own empty lock directory."],

  // index.js
  ["index.js", "handleToolCall[create_signature]", "writeFile", 1, PLAN_WRITER, "Writes the saved-signature record in the private signatures folder; replacing an existing one is checked against the approved plan first."],
  ["index.js", "handleToolCall[save_profile]", "writeFile", 1, PRIVATE_STATE, "Writes a form profile in the private profiles folder (documented: replaces a profile of the same name without asking)."],
  ["helpers.js", "removeCreated", "rmdir", 1, OWN_EMPTY_FOLDER, "A cancelled bulk fill removes an output folder it created, only while lstat shows the same device, inode and birth time recorded at creation (not a symlink or a replacement), its real path is inside the allowed folders, and it is empty."],
  ["index.js", "main", "chmod", 1, PRIVATE_STATE, "Restricts the private profiles, signatures and backups folders to the owner."],
  ["index.js", "main", "copyFile", 1, PRIVATE_STATE, "Migrates profiles from the old private profiles folder to the current one, only where none exists yet."],
  ["index.js", "ensurePluginWorkspace", "chmodSync", 1, PRIVATE_STATE, "Restricts the plugin's private workspace folder to the owner."],
  ["index.js", "ensurePluginDataConfigTemplate", "writeFileSync", 1, PRIVATE_STATE, "Creates the plugin data config template in the plugin's own data folder."],
  ["index.js", "acquireMutationLock", "open", 1, PRIVATE_STATE, "Creates a per-document mutation lock candidate (wx) in the private backups folder."],
  ["index.js", "acquireMutationLock", "link", 1, PRIVATE_STATE, "Publishes that lock in the private backups folder without overwriting."],
  ["index.js", "acquireMutationLock", "rename", 1, PRIVATE_STATE, "Reclaims a stale lock of a dead process in the private backups folder."],
  ["index.js", "removeMutationArtifact", "unlink", 1, PRIVATE_STATE, "Removes PDF Tools' own lock files in the private backups folder after verifying their identity."],
  ["index.js", "publishBackupRecord", "open", 1, PRIVATE_STATE, "Creates a backup record (wx) in the private backups folder."],
  ["index.js", "publishBackupRecord", "link", 1, PRIVATE_STATE, "Publishes that backup record without overwriting."],
  ["index.js", "publishBackupRecord", "unlink", 1, PRIVATE_STATE, "Removes that record's temporary file in the same private folder."],
  ["index.js", "replaceBackupRecord", "open", 1, PRIVATE_STATE, "Creates a backup record's next version (wx) in the private backups folder."],
  ["index.js", "replaceBackupRecord", "rename", 1, PRIVATE_STATE, "Publishes it over PDF Tools' own previous record."],
  ["index.js", "replaceBackupRecord", "unlink", 1, PRIVATE_STATE, "Removes that record's temporary file in the same private folder."],
  ["index.js", "ensureBackupForCanonicalPath", "open", 1, PRIVATE_STATE, "Creates the immutable original backup (wx) in the private backups folder."],
  ["index.js", "ensureBackupForCanonicalPath", "rename", 1, PRIVATE_STATE, "Publishes that backup under a free name in the private backups folder."],
  ["index.js", "ensureBackupForCanonicalPath", "unlink", 3, PRIVATE_STATE, "Removes a backup or its temporary file that this call created and could not complete."],

  // Local OCR: private job and proposal state.
  ["local-ocr-jobs.js", "publishJson", "open", 1, PRIVATE_STATE, "Creates a job record's temporary file (wx) in the private OCR jobs folder."],
  ["local-ocr-jobs.js", "publishJson", "link", 1, PRIVATE_STATE, "Publishes that job record without overwriting."],
  ["local-ocr-jobs.js", "publishJson", "unlink", 1, PRIVATE_STATE, "Removes that record's temporary file in the same private folder."],
  ["local-ocr-jobs.js", "acquireLock", "rename", 1, PRIVATE_STATE, "Reclaims a dead process's job lock in the private OCR jobs folder."],
  ["local-ocr-jobs.js", "acquireLock", "unlink", 2, PRIVATE_STATE, "Removes PDF Tools' own job lock files."],
  ["local-ocr-jobs.js", "acquireLock", "rmdir", 2, PRIVATE_STATE, "Removes PDF Tools' own empty job lock directories."],
  ["local-ocr-jobs.js", "acquireLock", "rm", 1, PRIVATE_STATE, "Removes a reclaimed job lock directory of a dead process."],
  ["local-ocr-tools.js", "writePrivate", "open", 1, PRIVATE_STATE, "Creates a private OCR proposal file (wx) in the private proposals folder."],
  ["local-ocr-tools.js", "createLocalOcrToolHandler", "chmod", 1, PRIVATE_STATE, "Restricts the private OCR proposals folder to the owner."],

  // Lumin signing handoff: private operation records.
  ["lumin-sign-v1-operation.js", "writeExclusiveJson", "open", 1, PRIVATE_STATE, "Creates a Lumin operation record (wx) in its private operation folder."],
  ["lumin-sign-v1-operation.js", "commitExclusiveJson", "link", 1, PRIVATE_STATE, "Publishes that record without overwriting."],
  ["lumin-sign-v1-operation.js", "commitExclusiveJson", "unlink", 1, PRIVATE_STATE, "Removes that record's staging file."],
  ["lumin-sign-v1-operation.js", "reconcileStagingRoot", "link", 1, PRIVATE_STATE, "Completes an interrupted record publish in the private operation folder."],
  ["lumin-sign-v1-operation.js", "unlinkMatchingStagingEntry", "unlink", 1, PRIVATE_STATE, "Removes a verified staging entry in the private operation folder."],
  ["lumin-sign-v1-operation.js", "unlinkRetainedPollObservation", "unlink", 1, PRIVATE_STATE, "Removes an expired poll observation in the private operation folder."],

  // Worker processes: one-operation temporary directories and their pipes.
  ["pdf-lib-subprocess.js", "runPdfLibOperation", "chmod", 1, PRIVATE_STATE, "Restricts the operation's own temporary directory to the owner."],
  ["pdf-lib-subprocess.js", "cleanup", "rm", 1, PRIVATE_STATE, "Removes the operation's own temporary directory."],
  ["pdf-lib-subprocess.js", "inspectHostPdfBytes", "chmod", 1, PRIVATE_STATE, "Restricts the inspection's own temporary directory to the owner."],
  ["pdf-lib-subprocess.js", "inspectHostPdfBytes", "writeFile", 1, PRIVATE_STATE, "Writes the bytes under inspection into that temporary directory."],
  ["pdf-lib-subprocess.js", "inspectHostPdfBytes", "rm", 1, PRIVATE_STATE, "Removes that one-operation temporary directory."],
  ["pdf-lib-worker.js", "stageOutputs", "writeFile", 1, PRIVATE_STATE, "Stages output bytes in the operation's temporary directory; the parent commits them through the plan writer."],
  ["pdf-lib-worker.js", "main", "writeSync", 2, PRIVATE_STATE, "Writes the protocol response to stdout (descriptor 1), the parent's pipe."],
  ["pdf-lib-worker.js", "<module>", "writeSync", 1, PRIVATE_STATE, "Writes a fatal error to stderr (descriptor 2), the parent's pipe."],
  ["pdfjs-bounded.js", "importPatchedWorker", "writeFileSync", 1, PRIVATE_STATE, "Writes the patched PDF.js worker module into its own temporary directory."],
  ["pdfjs-bounded.js", "importPatchedWorker", "rmSync", 1, PRIVATE_STATE, "Removes that one-operation temporary directory."],
  ["pdfjs-subprocess.js", "runPdfjsSubprocess", "chmod", 1, PRIVATE_STATE, "Restricts the operation's own temporary directory to the owner."],
  ["pdfjs-subprocess.js", "createNativeCanvasMarker", "openSync", 1, PRIVATE_STATE, "Creates the native-canvas crash marker (wx) in PDF Tools' private state."],
  ["pdfjs-subprocess.js", "createNativeCanvasMarker", "writeFileSync", 1, PRIVATE_STATE, "Writes that marker in PDF Tools' private state."],
  ["pdfjs-subprocess.js", "replaceNativeCanvasMarker", "openSync", 1, PRIVATE_STATE, "Creates the marker's next version (wx)."],
  ["pdfjs-subprocess.js", "replaceNativeCanvasMarker", "writeFileSync", 1, PRIVATE_STATE, "Writes the marker's next version in private state."],
  ["pdfjs-subprocess.js", "replaceNativeCanvasMarker", "renameSync", 1, PRIVATE_STATE, "Publishes it over PDF Tools' own previous marker."],
  ["pdfjs-subprocess.js", "armNativeCanvasAttempt", "rmSync", 1, PRIVATE_STATE, "Removes PDF Tools' own attempt marker."],
  ["pdfjs-subprocess.js", "clearNativeCanvasAttempt", "rmSync", 1, PRIVATE_STATE, "Removes PDF Tools' own attempt marker."],
  ["pdfjs-worker.js", "withPrivateSystemRenderWorkspace", "chmod", 1, PRIVATE_STATE, "Restricts the render's own temporary workspace to the owner."],
  ["pdfjs-worker.js", "withPrivateSystemRenderWorkspace", "rm", 1, PRIVATE_STATE, "Removes that one-render temporary workspace."],
  ["pdfjs-worker.js", "writeSinglePagePdf", "writeFile", 1, PRIVATE_STATE, "Writes a one-page PDF into the render's temporary workspace for the system renderer."],
  ["pdfjs-worker.js", "writeBinary", "writeSync", 1, PRIVATE_STATE, "Writes result bytes to descriptor 3, the parent's result pipe."],
];

const keyOf = ({ file, scope, call }) => `${file} ${scope} ${call}`;

async function sitesIn(directory) {
  const counts = new Map();
  const files = (await fs.readdir(path.join(ROOT, directory))).filter(file => /\.(m|c)?js$/.test(file)).sort();
  for (const file of files) {
    const source = await fs.readFile(path.join(ROOT, directory, file), "utf8");
    for (const site of fsWriteSites(source, file)) counts.set(keyOf(site), (counts.get(keyOf(site)) ?? 0) + 1);
  }
  return counts;
}

const allowed = new Map(ALLOWED.map(([file, scope, call, count]) => [keyOf({ file, scope, call }), count]));

describe("no direct fs write outside the plan writers and private state", () => {
  it("lists every allowed site once, with its kind and reason", () => {
    expect(allowed.size).toBe(ALLOWED.length);
    for (const [file, scope, call, count, kind, why] of ALLOWED) {
      expect([PLAN_WRITER, PRIVATE_STATE, OWN_EMPTY_FOLDER], `${file} ${scope} ${call}`).toContain(kind);
      expect(Number.isInteger(count) && count > 0, `${file} ${scope} ${call}`).toBe(true);
      expect(typeof why === "string" && why.length > 20, `${file} ${scope} ${call}`).toBe(true);
    }
  });

  it("finds no write in server/ that is not listed, and no listed site that is gone", async () => {
    const found = await sitesIn("server");
    const unlisted = [...found].filter(([key, count]) => allowed.get(key) !== count).map(([key, count]) => `${key} x${count} (allowed x${allowed.get(key) ?? 0})`);
    expect(unlisted, "fs writes outside the allowlist: route them through the plan writer, or list them with a reason").toEqual([]);
    const stale = [...allowed.keys()].filter(key => !found.has(key));
    expect(stale, "allowlist entries that no longer match a site").toEqual([]);
  });

  it("finds no write in the share mirror that is not listed", async () => {
    const found = await sitesIn("pdf-toolkit-mcp-share/server");
    const unlisted = [...found].filter(([key, count]) => (allowed.get(key) ?? 0) < count).map(([key, count]) => `${key} x${count}`);
    expect(unlisted).toEqual([]);
  });

  it("catches each kind of write it is meant to catch", () => {
    const sample = `
      import fs, { rm as remove } from "node:fs/promises";
      import { createWriteStream, openSync, constants } from "node:fs";
      const fsp = fs;
      const { writeFile } = fs;
      async function a() { await fs.writeFile("x", "y"); await fsp.rename("a", "b"); await remove("z"); await writeFile("q", "r"); }
      function b() { createWriteStream("w"); openSync("o", "a"); openSync("p", constants.O_RDONLY); openSync("q", "r"); }
      async function c(fsOps) { await fsOps.open("t", "wx"); await fsOps.open("u", constants.O_RDWR); await fsOps.copyFile("s", "d"); }
      const tool = { run(name) { switch (name) { case "save": return fs.appendFile("f", "g"); } } };
      async function d() { const m = await import("node:fs/promises"); await m.unlink("k"); }
    `;
    const found = fsWriteSites(sample, "sample.js").map(keyOf).sort();
    expect(found).toEqual([
      "sample.js a rename", "sample.js a rm", "sample.js a writeFile", "sample.js a writeFile",
      "sample.js b createWriteStream", "sample.js b openSync",
      "sample.js c copyFile", "sample.js c open", "sample.js c open",
      "sample.js d unlink",
      "sample.js run[save] appendFile",
    ].sort());
  });
});
