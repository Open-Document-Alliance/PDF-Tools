// The plan a person approved (server/write-plan.js) is enforced where PDF
// Tools writes. That only holds if those writers are the only way to change a
// file. This test catches direct fs calls: in every module the server can load
// (each .js in server/ and every local module they import or start, here and
// in the share mirror), it finds each fs call that can write, rename, copy,
// remove, truncate, link or change permissions, ownership or times, and open()
// with anything but a read flag, and requires each one to be listed below with
// the reason it is allowed. A new site fails until it is listed; a listed site
// that no longer exists fails too, so the list stays exact.
//
// The scanner follows fs as a value (test/helpers/fs-write-sites.mjs). Any use
// of fs it cannot classify (passed on, stored, spread, reached by a computed
// name, .call/.apply/.bind, a dynamic import or require of a module named at
// run time, a computed member of process, process.binding, getBuiltinModule,
// eval, Function, another fs library, a re-export of fs) is an escape, and
// fails unless ESCAPES lists it with a reason. fs handed to an imported
// function counts only when the function that module exports under that name
// takes it as fsOps or fileSystem, names the scanner tracks.
//
// It catches direct fs calls; it is not a proof that nothing else can write.
// Out of its scope: builtins other than fs that can write a file
// (process.report, v8.writeHeapSnapshot, node:sqlite), code run from a string
// in a worker or child process, FileHandle metadata methods reached other
// than by name, CommonJS module.require, native addons and third-party
// packages in node_modules.
//
// Every site falls in one of four kinds:
// - PLAN WRITER: the atomic output transaction in helpers.js, which every
//   user-visible PDF, download, CSV and Markdown output passes through, and
//   which checks assertApprovedOutputs before it changes anything. Saved
//   signature records go through it too.
// - PRIVATE STATE: PDF Tools' own folders (profiles, signatures, backups,
//   plugin data, OCR jobs, Lumin operations) and temporary directories it
//   creates for one operation. None of these is a document a person asked
//   PDF Tools to change.
// - OWN EMPTY FOLDER: rmdir of an empty folder the same call created, when a
//   cancel stops it before anything was written. rmdir cannot remove a file
//   or a folder that holds one.
// - IN-MEMORY FS: the vendored qpdf runtime's Emscripten filesystem, which
//   lives in the worker's memory. The runtime uses Node's fs only to read its
//   .wasm file, which the scanner confirms (it finds no Node fs write there).
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeFsUse, fsEscapes, fsWriteSites, serverModuleGraph, takesFsParameter } from "./helpers/fs-write-sites.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PLAN_WRITER = "PLAN WRITER";
const PRIVATE_STATE = "PRIVATE STATE";
const OWN_EMPTY_FOLDER = "OWN EMPTY FOLDER";
const IN_MEMORY_FS = "IN-MEMORY FS";

// [file, function[case], call, count, kind, why]
const ALLOWED = [
  // helpers.js: the atomic output transaction (plan writer) and its sidecars.
  ["server/helpers.js", "writePdfOutputsAtomicUnmarked", "rename", 1, PLAN_WRITER, "Moves an approved target aside to its rollback name; runs after assertApprovedOutputs."],
  ["server/helpers.js", "writePdfOutputsAtomicUnmarked", "link", 2, PLAN_WRITER, "Publishes a staged output under its target name without overwriting; runs after assertApprovedOutputs."],
  ["server/helpers.js", "stageAtomicOutput", "open", 1, PLAN_WRITER, "Creates the transaction's own staging file (wx) beside the target."],
  ["server/helpers.js", "writeAtomicJournal", "open", 1, PLAN_WRITER, "Creates the transaction's journal file (wx) beside the target."],
  ["server/helpers.js", "writeAtomicJournal", "rename", 1, PLAN_WRITER, "Publishes the transaction's journal over its own previous version."],
  ["server/helpers.js", "recoverAtomicJournal", "rename", 1, PLAN_WRITER, "Puts back the original that an interrupted transaction moved aside, as its journal records."],
  ["server/helpers.js", "setAsideUnresolvedJournal", "rename", 2, PLAN_WRITER, "For a transaction whose outcome cannot be established exactly: puts an original back from its rollback when the target name is free and the rollback verifies exactly, and renames the transaction's own journal so it stops blocking later writes. A target that exists is left as found."],
  ["server/helpers.js", "removeAtomicArtifact", "unlink", 1, PLAN_WRITER, "Removes the transaction's own staging, rollback or journal file after verifying its identity."],
  ["server/helpers.js", "acquireAtomicOutputDirectoryLock", "open", 1, PLAN_WRITER, "Creates the transaction's lock-owner file (wx) inside its own lock directory."],
  ["server/helpers.js", "acquireAtomicOutputDirectoryLock", "rename", 1, PLAN_WRITER, "Publishes the transaction's own lock directory."],
  ["server/helpers.js", "reclaimStaleOutputLock", "rename", 2, PLAN_WRITER, "Moves aside a lock directory whose owner is gone or that a failed lock step abandoned, only while it still holds the same owner record (or is still empty), so it can be removed; puts back a newer lock the move caught."],
  ["server/helpers.js", "removeOutputLockDirectory", "rmdir", 1, PLAN_WRITER, "Removes the transaction's own empty lock directory."],

  // index.js
  ["server/index.js", "handleToolCall[save_profile]", "writeFile", 1, PRIVATE_STATE, "Writes a form profile in the private profiles folder (documented: replaces a profile of the same name without asking)."],
  ["server/helpers.js", "removeCreated", "rmdir", 1, OWN_EMPTY_FOLDER, "A cancelled bulk fill removes an output folder it created, only while it and every folder up to the existing one it was created in still show the device, inode and birth time recorded at creation, its real path is the one recorded then and inside the allowed folders, and it is empty"],
  ["server/index.js", "main", "chmod", 1, PRIVATE_STATE, "Restricts the private profiles, signatures and backups folders to the owner."],
  ["server/index.js", "main", "copyFile", 1, PRIVATE_STATE, "Migrates profiles from the old private profiles folder to the current one, only where none exists yet."],
  ["server/index.js", "ensurePluginWorkspace", "chmodSync", 1, PRIVATE_STATE, "Restricts the plugin's private workspace folder to the owner."],
  ["server/index.js", "ensurePluginDataConfigTemplate", "writeFileSync", 1, PRIVATE_STATE, "Creates the plugin data config template in the plugin's own data folder."],
  ["server/index.js", "acquireMutationLock", "open", 1, PRIVATE_STATE, "Creates a per-document mutation lock candidate (wx) in the private backups folder."],
  ["server/index.js", "acquireMutationLock", "link", 1, PRIVATE_STATE, "Publishes that lock in the private backups folder without overwriting."],
  ["server/index.js", "acquireMutationLock", "rename", 1, PRIVATE_STATE, "Reclaims a stale lock of a dead process in the private backups folder."],
  ["server/index.js", "removeMutationArtifact", "unlink", 1, PRIVATE_STATE, "Removes PDF Tools' own lock files in the private backups folder after verifying their identity."],
  ["server/index.js", "publishBackupRecord", "open", 1, PRIVATE_STATE, "Creates a backup record (wx) in the private backups folder."],
  ["server/index.js", "publishBackupRecord", "link", 1, PRIVATE_STATE, "Publishes that backup record without overwriting."],
  ["server/index.js", "publishBackupRecord", "unlink", 1, PRIVATE_STATE, "Removes that record's temporary file in the same private folder."],
  ["server/index.js", "replaceBackupRecord", "open", 1, PRIVATE_STATE, "Creates a backup record's next version (wx) in the private backups folder."],
  ["server/index.js", "replaceBackupRecord", "rename", 1, PRIVATE_STATE, "Publishes it over PDF Tools' own previous record."],
  ["server/index.js", "replaceBackupRecord", "unlink", 1, PRIVATE_STATE, "Removes that record's temporary file in the same private folder."],
  ["server/index.js", "ensureBackupForCanonicalPath", "open", 1, PRIVATE_STATE, "Creates the immutable original backup (wx) in the private backups folder."],
  ["server/index.js", "ensureBackupForCanonicalPath", "rename", 1, PRIVATE_STATE, "Publishes that backup under a free name in the private backups folder."],
  ["server/index.js", "ensureBackupForCanonicalPath", "unlink", 3, PRIVATE_STATE, "Removes a backup or its temporary file that this call created and could not complete."],

  // Local OCR: private job and proposal state.
  ["server/local-ocr-jobs.js", "publishJson", "open", 1, PRIVATE_STATE, "Creates a job record's temporary file (wx) in the private OCR jobs folder."],
  ["server/local-ocr-jobs.js", "publishJson", "link", 1, PRIVATE_STATE, "Publishes that job record without overwriting."],
  ["server/local-ocr-jobs.js", "publishJson", "unlink", 1, PRIVATE_STATE, "Removes that record's temporary file in the same private folder."],
  ["server/local-ocr-jobs.js", "acquireLock", "rename", 1, PRIVATE_STATE, "Reclaims a dead process's job lock in the private OCR jobs folder."],
  ["server/local-ocr-jobs.js", "acquireLock", "unlink", 2, PRIVATE_STATE, "Removes PDF Tools' own job lock files."],
  ["server/local-ocr-jobs.js", "acquireLock", "rmdir", 2, PRIVATE_STATE, "Removes PDF Tools' own empty job lock directories."],
  ["server/local-ocr-jobs.js", "acquireLock", "rm", 1, PRIVATE_STATE, "Removes a reclaimed job lock directory of a dead process."],
  ["server/local-ocr-tools.js", "writePrivate", "open", 1, PRIVATE_STATE, "Creates a private OCR proposal file (wx) in the private proposals folder."],
  ["server/local-ocr-tools.js", "createLocalOcrToolHandler", "chmod", 1, PRIVATE_STATE, "Restricts the private OCR proposals folder to the owner."],

  // Lumin signing handoff: private operation records.
  ["server/lumin-sign-v1-operation.js", "writeExclusiveJson", "open", 1, PRIVATE_STATE, "Creates a Lumin operation record (wx) in its private operation folder."],
  ["server/lumin-sign-v1-operation.js", "commitExclusiveJson", "link", 1, PRIVATE_STATE, "Publishes that record without overwriting."],
  ["server/lumin-sign-v1-operation.js", "commitExclusiveJson", "unlink", 1, PRIVATE_STATE, "Removes that record's staging file."],
  ["server/lumin-sign-v1-operation.js", "reconcileStagingRoot", "link", 1, PRIVATE_STATE, "Completes an interrupted record publish in the private operation folder."],
  ["server/lumin-sign-v1-operation.js", "unlinkMatchingStagingEntry", "unlink", 1, PRIVATE_STATE, "Removes a verified staging entry in the private operation folder."],
  ["server/lumin-sign-v1-operation.js", "unlinkRetainedPollObservation", "unlink", 1, PRIVATE_STATE, "Removes an expired poll observation in the private operation folder."],

  // Verified extraction workspaces: private state under PDF Tools' profiles
  // folder (verified-extraction-workspaces/workspace-<sha256 of a pattern-limited id>).
  ...[
    ["writeExclusiveFile", "open", 1, "Creates a workspace record (wx)."],
    ["acquireWriterAuthority", "link", 1, "Publishes the workspace's writer lock without overwriting."],
    ["acquireWriterAuthority", "unlink", 1, "Removes that lock's claim file."],
    ["releaseWriterAuthority", "unlink", 2, "Releases the workspace's own writer lock."],
    ["publishGeneration", "rename", 1, "Publishes the workspace's next generation over its own pointer."],
    ["publishGenesis", "rename", 1, "Publishes a new workspace's first generation."],
    ["acquireCreatorOperationLease", "link", 1, "Publishes a workspace creation lease without overwriting."],
    ["acquireCreatorOperationLease", "unlink", 6, "Removes the lease's own claim files, or a dead creator's lease."],
    ["acquireCreatorOperationLease", "rename", 1, "Reclaims a dead creator's lease."],
    ["createExtractionWorkspace", "unlink", 2, "Removes the workspace's own staging files."],
    ["createExtractionWorkspace", "link", 1, "Publishes a new workspace without overwriting."],
    ["recoverExtractionWorkspace", "unlink", 1, "Removes a stale staging file during recovery."],
    ["recoverExtractionWorkspace", "rename", 2, "Completes or rolls back an interrupted publish during recovery."],
    ["removeDirectory", "unlink", 1, "Removes a deleted workspace's files."],
    ["removeDirectory", "rmdir", 1, "Removes a deleted workspace's folders."],
    ["clearUnadmittedWriterClaimDuringDeletion", "unlink", 1, "Removes an unadmitted writer claim while deleting a workspace."],
    ["abandonExtractionWorkspaceInitialization", "rm", 1, "Removes a workspace whose creation was abandoned."],
    ["abandonExtractionWorkspaceInitialization", "unlink", 1, "Removes that workspace's creation marker."],
    ["deleteExtractionWorkspace", "unlink", 2, "Removes the workspace's records when delete_extraction_workspace is called."],
    ["completeExtractionWorkspaceDeletion", "unlink", 2, "Finishes an interrupted workspace deletion."],
    ["abandonExtractionWorkspaceDeletionIntent", "unlink", 1, "Removes a workspace's abandoned deletion intent."],
  ].map(([scope, call, count, why]) => ["scripts/verified-extraction-workspace.mjs", scope, call, count, PRIVATE_STATE,
    `${why} Inside the private verified-extraction workspaces folder.`]),

  // Worker processes: one-operation temporary directories and their pipes.
  ["server/pdf-lib-subprocess.js", "runPdfLibOperation", "chmod", 1, PRIVATE_STATE, "Restricts the operation's own temporary directory to the owner."],
  ["server/pdf-lib-subprocess.js", "cleanup", "rm", 1, PRIVATE_STATE, "Removes the operation's own temporary directory."],
  ["server/pdf-lib-subprocess.js", "inspectHostPdfBytes", "chmod", 1, PRIVATE_STATE, "Restricts the inspection's own temporary directory to the owner."],
  ["server/pdf-lib-subprocess.js", "inspectHostPdfBytes", "writeFile", 1, PRIVATE_STATE, "Writes the bytes under inspection into that temporary directory."],
  ["server/pdf-lib-subprocess.js", "inspectHostPdfBytes", "rm", 1, PRIVATE_STATE, "Removes that one-operation temporary directory."],
  ["server/pdf-lib-worker.js", "stageOutputs", "writeFile", 1, PRIVATE_STATE, "Stages output bytes in the operation's temporary directory; the parent commits them through the plan writer."],
  ["server/pdf-lib-worker.js", "writeAllSync", "writeSync", 1, PRIVATE_STATE, "Writes the protocol response to stdout (descriptor 1), the parent's pipe, looping until every byte is out."],
  ["server/pdf-lib-worker.js", "<module>", "writeSync", 1, PRIVATE_STATE, "Writes a fatal error to stderr (descriptor 2), the parent's pipe."],
  ["server/pdfjs-bounded.js", "importPatchedWorker", "writeFileSync", 1, PRIVATE_STATE, "Writes the patched PDF.js worker module into its own temporary directory."],
  ["server/pdfjs-bounded.js", "importPatchedWorker", "rmSync", 1, PRIVATE_STATE, "Removes that one-operation temporary directory."],
  ["server/pdfjs-subprocess.js", "runPdfjsSubprocess", "chmod", 1, PRIVATE_STATE, "Restricts the operation's own temporary directory to the owner."],
  ["server/pdfjs-subprocess.js", "createNativeCanvasMarker", "openSync", 1, PRIVATE_STATE, "Creates the native-canvas crash marker (wx) in PDF Tools' private state."],
  ["server/pdfjs-subprocess.js", "createNativeCanvasMarker", "writeFileSync", 1, PRIVATE_STATE, "Writes that marker in PDF Tools' private state."],
  ["server/pdfjs-subprocess.js", "replaceNativeCanvasMarker", "openSync", 1, PRIVATE_STATE, "Creates the marker's next version (wx)."],
  ["server/pdfjs-subprocess.js", "replaceNativeCanvasMarker", "writeFileSync", 1, PRIVATE_STATE, "Writes the marker's next version in private state."],
  ["server/pdfjs-subprocess.js", "replaceNativeCanvasMarker", "renameSync", 1, PRIVATE_STATE, "Publishes it over PDF Tools' own previous marker."],
  ["server/pdfjs-subprocess.js", "armNativeCanvasAttempt", "rmSync", 1, PRIVATE_STATE, "Removes PDF Tools' own attempt marker."],
  ["server/pdfjs-subprocess.js", "clearNativeCanvasAttempt", "rmSync", 1, PRIVATE_STATE, "Removes PDF Tools' own attempt marker."],
  ["server/pdfjs-worker.js", "withPrivateSystemRenderWorkspace", "chmod", 1, PRIVATE_STATE, "Restricts the render's own temporary workspace to the owner."],
  ["server/pdfjs-worker.js", "withPrivateSystemRenderWorkspace", "rm", 1, PRIVATE_STATE, "Removes that one-render temporary workspace."],
  ["server/pdfjs-worker.js", "writeSinglePagePdf", "writeFile", 1, PRIVATE_STATE, "Writes a one-page PDF into the render's temporary workspace for the system renderer."],
  ["server/pdfjs-worker.js", "writeBinary", "writeSync", 1, PRIVATE_STATE, "Writes result bytes to descriptor 3, the parent's result pipe."],

  // The vendored qpdf runtime (loaded by qpdf-decrypt-worker.js). Its names
  // are the minified ones of the pinned build in vendor/qpdf-wasm.
  ...[
    ["fb", "handle.chmod", 2, "Sets a mode on a file in its in-memory filesystem while writing it there."],
    ["lchmod", "handle.chmod", 1, "Its in-memory filesystem's lchmod."],
    ["lchown", "handle.chown", 1, "Its in-memory filesystem's lchown."],
    ["open", "handle.chmod", 1, "Sets the mode of a file its in-memory filesystem creates."],
  ].map(([scope, call, count, why]) => ["vendor/qpdf-wasm/runtime/qpdf.mjs", scope, call, count, IN_MEMORY_FS,
    `${why} Emscripten's FS object, in the worker's memory, not Node's fs.`]),
];

// Uses of fs the scanner cannot follow, each with the reason it is safe.
// [file, function, what, count, why]
const ESCAPES = [
  ["server/pdfjs-bounded.js", "importPatchedWorker", "import() of a module named at run time", 2,
    "Evaluates PDF.js's own worker (node_modules/pdfjs-dist) after patching it in memory to bound it, first as a data: URL and else from the private temporary file listed above. The code is the third-party PDF.js worker, outside this guard."],
];

const keyOf = ({ file, scope, call }) => `${file} ${scope} ${call}`;

const graphOptions = {
  readFile: file => fs.readFile(file, "utf8"),
  exists: file => fs.access(file).then(() => true, () => false),
};

// Sites in every module the server can load from `tree` (the repository, or
// the share mirror), keyed by path relative to that tree. Escapes are counted
// the same way; fs handed to an imported function that does not take it as a
// tracked parameter is one too.
async function sitesIn(tree) {
  const root = path.join(ROOT, tree);
  const counts = new Map();
  const escapes = new Map();
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  const modules = await serverModuleGraph(root, graphOptions);
  for (const module of modules) {
    const source = await fs.readFile(path.join(root, module), "utf8");
    const result = analyzeFsUse(source, module);
    for (const site of result.sites) count(counts, keyOf(site));
    for (const entry of result.escapes) count(escapes, escapeKeyOf(entry));
    for (const handoff of result.handoffs) {
      const target = path.join(root, path.dirname(module), handoff.from);
      const takes = await fs.readFile(target, "utf8").then(text => takesFsParameter(text, handoff.name, handoff.index, handoff.property), () => false);
      const where = handoff.property ? `${handoff.property} of argument ${handoff.index}` : `argument ${handoff.index}`;
      if (!takes) count(escapes, escapeKeyOf({ ...handoff, what: `fs passed to ${handoff.name}() ${where}, which does not take it as fsOps or fileSystem` }));
    }
  }
  return { counts, escapes, modules };
}

const escapeKeyOf = ({ file, scope, what }) => `${file} ${scope}: ${what}`;
const allowedEscapes = new Map(ESCAPES.map(([file, scope, what, count]) => [escapeKeyOf({ file, scope, what }), count]));
const unlistedEscapes = (found, { exact }) => [...found]
  .filter(([key, count]) => (exact ? allowedEscapes.get(key) !== count : (allowedEscapes.get(key) ?? 0) < count))
  .map(([key, count]) => `${key} x${count}`);

const allowed = new Map(ALLOWED.map(([file, scope, call, count]) => [keyOf({ file, scope, call }), count]));

describe("no direct fs write outside the plan writers and private state", () => {
  it("lists every allowed site once, with its kind and reason", () => {
    expect(allowed.size).toBe(ALLOWED.length);
    for (const [file, scope, call, count, kind, why] of ALLOWED) {
      expect([PLAN_WRITER, PRIVATE_STATE, OWN_EMPTY_FOLDER, IN_MEMORY_FS], `${file} ${scope} ${call}`).toContain(kind);
      expect(Number.isInteger(count) && count > 0, `${file} ${scope} ${call}`).toBe(true);
      expect(typeof why === "string" && why.length > 20, `${file} ${scope} ${call}`).toBe(true);
    }
  });

  it("finds no write in any module the server loads that is not listed, and no listed site that is gone", async () => {
    const { counts: found, escapes, modules } = await sitesIn(".");
    expect(modules).toContain("scripts/verified-extraction-workspace.mjs");
    expect(modules).toContain("vendor/qpdf-wasm/runtime/qpdf.mjs");
    expect(unlistedEscapes(escapes, { exact: true }), "uses of fs the scanner cannot follow: remove them, or list them in ESCAPES with a reason").toEqual([]);
    expect([...allowedEscapes.keys()].filter(key => !escapes.has(key)), "ESCAPES entries that no longer match").toEqual([]);
    const unlisted = [...found].filter(([key, count]) => allowed.get(key) !== count).map(([key, count]) => `${key} x${count} (allowed x${allowed.get(key) ?? 0})`);
    expect(unlisted, "fs writes outside the allowlist: route them through the plan writer, or list them with a reason").toEqual([]);
    const stale = [...allowed.keys()].filter(key => !found.has(key));
    expect(stale, "allowlist entries that no longer match a site").toEqual([]);
  });

  it("finds no write in the share mirror that is not listed", async () => {
    const { counts: found, escapes } = await sitesIn("pdf-toolkit-mcp-share");
    expect(unlistedEscapes(escapes, { exact: false })).toEqual([]);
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
    const escapes = fsEscapes(`
      import fs from "node:fs";
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      require("pdfjs-dist"); require(name);
      fs[method]("x"); fs.writeFile.call(null, "y"); process.getBuiltinModule("fs");
    `, "escape.js").map(entry => entry.what);
    expect(escapes).toEqual([
      "getBuiltinModule", "require() of a module named at run time", "computed member on fs", "fs.writeFile used as a value",
    ]);
    expect(found).toEqual([
      "sample.js a rename", "sample.js a rm", "sample.js a writeFile", "sample.js a writeFile",
      "sample.js b createWriteStream", "sample.js b openSync",
      "sample.js c copyFile", "sample.js c open", "sample.js c open",
      "sample.js d unlink",
      "sample.js run[save] appendFile",
    ].sort());
  });

  // Each way of getting a write past a name-based scan must end as a site or
  // an escape: never as nothing.
  it.each([
    ["method alias", `import fs from "node:fs/promises"; const w = fs.writeFile; export async function f(){ await w("x","y"); }`],
    ["assigned alias", `import fs from "node:fs/promises"; let w; w = fs.unlink; export async function f(){ await w("x"); }`],
    ["Reflect.apply", `import fs from "node:fs/promises"; export async function f(){ await Reflect.apply(fs.rm, fs, ["x"]); }`],
    ["promisify", `import fs from "node:fs"; import { promisify } from "node:util"; const r = promisify(fs.rename); export async function f(){ await r("a","b"); }`],
    ["member of an awaited import", `export async function f(){ await (await import("node:fs/promises")).writeFile("x","y"); }`],
    ["import .then", `export function f(){ return import("node:fs/promises").then(m => m.writeFile("x","y")); }`],
    ["template import", "export async function f(){ const m = await import(`node:${'fs'}/promises`); await m.writeFile('x','y'); }"],
    ["import of a const", `const n = "node:fs"; export async function f(){ const m = await import(n); m.writeFileSync("x","y"); }`],
    ["WriteStream constructor", `import fs from "node:fs"; export function f(){ new fs.WriteStream("x").end("y"); }`],
    ["chmod on a read-only handle", `import fs from "node:fs/promises"; export async function f(){ const h = await fs.open("x","r"); await h.chmod(0o777); }`],
    ["inline createRequire", `import { createRequire } from "node:module"; export function f(){ createRequire(import.meta.url)("node:fs").writeFileSync("x","y"); }`],
    ["reassigned require", `import { createRequire } from "node:module"; const req = createRequire(import.meta.url); const r2 = req; export function f(){ r2("fs").unlinkSync("x"); }`],
    ["createRequire from a dynamic import", `var {createRequire:aa}=await import("node:module"),ba=aa(import.meta.url); ba("node:fs").rmSync("x");`],
    ["module.Module", `import mod from "node:module"; mod.Module._load("fs").rmSync("x");`],
    ["process.binding", `export function f(){ process.binding("fs"); }`],
    ["getBuiltinModule destructured", `const { getBuiltinModule } = process; getBuiltinModule("fs").rmSync("x");`],
    ["parameter destructuring", `import fs from "node:fs/promises"; async function g({ writeFile }){ await writeFile("x","y"); } export const f = () => g(fs);`],
    ["imported helper", `import fs from "node:fs/promises"; import { helper } from "./helper.js"; export const f = () => helper(fs);`],
    ["globalThis", `import * as fs from "node:fs"; globalThis.F = fs; export function f(){ globalThis.F.writeFileSync("x","y"); }`],
    ["options.fsOps", `export function f(options){ options.fsOps.unlink("x"); }`],
    ["lchown, futimes, lutimes", `import fs from "node:fs"; export function f(){ fs.lchownSync("x",0,0); fs.futimesSync(3,0,0); fs.lutimesSync("x",0,0); }`],
    ["object spread", `import fs from "node:fs/promises"; const o = { ...fs }; export async function f(){ await o.writeFile("x","y"); }`],
    ["array holder", `import fs from "node:fs/promises"; const ops = [fs.writeFile]; export async function f(){ await ops[0]("x","y"); }`],
    ["export", `import fs from "node:fs"; export { fs };`],
    ["named re-export", `export { writeFileSync as w, promises as p } from "node:fs";`],
    ["default re-export", `export { default as fsx } from "node:fs/promises";`],
    ["class field", `import fs from "node:fs"; class Store { static io = fs; } export function go(){ Store.io.writeFileSync("/x", "y"); }`],
    ["readFile with a write flag", `import fs from "node:fs/promises"; export async function f(){ await fs.readFile("x", { flag: "w" }); }`],
    ["readFileSync with a write flag", `import { readFileSync } from "node:fs"; export function f(){ readFileSync("x", { flag: "w+" }); }`],
    ["createReadStream with a write flag", `import fs from "node:fs"; export function f(){ fs.createReadStream("x", { flags: "w" }); }`],
    ["FileWriteStream", `import fs from "node:fs"; export function f(){ new fs.FileWriteStream("x"); }`],
    ["Utf8Stream", `import fs from "node:fs"; export function f(){ new fs.Utf8Stream({ dest: "x" }); }`],
    ["local const named O_RDONLY", `import fs from "node:fs"; export function f(){ const O_RDONLY = fs.constants.O_WRONLY | fs.constants.O_TRUNC; fs.openSync("x", O_RDONLY); }`],
    ["object property named O_RDONLY", `import fs from "node:fs/promises"; const F = { O_RDONLY: "w" }; export async function f(){ await fs.open("x", F.O_RDONLY); }`],
    ["helper parameter named O_RDONLY", `import fs from "node:fs/promises"; function flags(O_RDONLY){ return O_RDONLY; } export async function f(){ await fs.open("x", flags("w")); }`],
    ["let named O_NOFOLLOW", `import fs from "node:fs/promises"; let O_NOFOLLOW = "a"; export async function f(){ await fs.open("x", O_NOFOLLOW); }`],
    ["constants shadowed by a local", `import fs, { constants } from "node:fs"; function g(){ const constants = { O_RDONLY: "w" }; return constants; } export function f(){ fs.openSync("x", constants.O_RDONLY); }`],
    ["fsOps through Object.values", `import fs from "node:fs"; const o = { fsOps: fs }; export function f(){ for (const v of Object.values(o)) v.writeFileSync("x","y"); }`],
    ["fsOps to a third party", `import fs from "node:fs"; import lib from "some-lib"; export function f(){ lib({ fsOps: fs }); }`],
    ["fsOps renamed by a local receiver", `import fs from "node:fs"; function save(p, { fsOps: ops }){ ops.writeFileSync(p, "y"); } export function f(){ save("x", { fsOps: fs }); }`],
    ["computed member of process", `export function f(){ process["getBuiltin"+"Module"]("node:fs").writeFileSync("x","y"); }`],
    ["eval", `export async function f(){ const m = await eval("import('node:fs')"); m.writeFileSync("x","y"); }`],
    ["Function", `export async function f(){ const m = await new Function("return import('node:fs')")(); m.writeFileSync("x","y"); }`],
  ])("%s ends as a site or an escape", (_label, source) => {
    const { sites, escapes, handoffs } = analyzeFsUse(source, "case.js");
    expect(sites.length + escapes.length + handoffs.length).toBeGreaterThan(0);
  });

  it("follows fs into a function it is handed to, and requires an imported one to take it as fsOps", () => {
    const local = analyzeFsUse(`import fs from "node:fs/promises"; async function g(x){ await x.rm("y"); } export const f = () => g(fs);`, "local.js");
    expect(local.sites.map(site => `${site.scope} ${site.call}`)).toEqual(["g rm"]);
    const imported = analyzeFsUse(`import fs from "node:fs/promises"; import { helper } from "./helper.js"; export const f = () => helper(1, fs);`, "imported.js");
    expect(imported.handoffs).toEqual([{ file: "imported.js", scope: "f", from: "./helper.js", name: "helper", index: 1, property: null }]);
    expect(takesFsParameter("export async function helper(path, fsOps = fs) {}", "helper", 1)).toBe(true);
    expect(takesFsParameter("export async function helper(path, ops) { await ops.rm(path); }", "helper", 1)).toBe(false);
    // Only the exported binding counts, not a nested function of the same name.
    expect(takesFsParameter(`function inner(path, ops) { ops.writeFileSync(path, "y"); }
      export { inner as helper };
      export function unrelated() { function helper(path, fsOps) {} return helper; }`, "helper", 1)).toBe(false);
    expect(takesFsParameter("function inner(path, fsOps) {} export { inner as helper };", "helper", 1)).toBe(true);
    // { fsOps: fs } counts only when the receiver keeps the name.
    expect(takesFsParameter("export function save(path, { fsOps = fs } = {}) {}", "save", 1, "fsOps")).toBe(true);
    expect(takesFsParameter("const fake = {}; export function save(path, { fsOps: ops = fake } = {}) { ops.writeFileSync(path, 'y'); }", "save", 1, "fsOps")).toBe(false);
  });

  it("trusts a read-only open flag only from literals and fs.constants", () => {
    const sites = analyzeFsUse(`
      import fs, { constants } from "node:fs";
      import { constants as fsConstants } from "node:fs";
      const READ = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      function readOnly(c) { const noFollow = Number.isInteger(c.O_NOFOLLOW) ? c.O_NOFOLLOW : 0; return c.O_RDONLY | noFollow; }
      export function ok() { fs.openSync("a", "r"); fs.openSync("b", constants.O_RDONLY); fs.openSync("c", READ); fs.openSync("d", readOnly(constants)); fs.openSync("e", fs.constants.O_RDONLY); fs.readFileSync("f", "utf8"); fs.readFileSync("g", { encoding: "utf8", flag: "r" }); }
      export function writes() { fs.openSync("h", readOnly({ O_RDONLY: "w" })); fs.openSync("i", constants.O_WRONLY); }
    `, "flags.js").sites.map(site => `${site.scope} ${site.call}`);
    expect(sites).toEqual(["writes openSync", "writes openSync"]);
  });

  it("follows import(new URL(spec, import.meta.url).href) into the module graph", async () => {
    const files = {
      "server/a.js": `const SPEC = "../vendor/b.mjs"; export async function load(){ const url = new URL(SPEC, import.meta.url).href; return import(url); }`,
      "vendor/b.mjs": "export default 1;",
    };
    const modules = await serverModuleGraph("/virtual", {
      readFile: file => files[path.relative("/virtual", file)],
      exists: file => path.relative("/virtual", file) in files,
      readdir: async () => ["a.js"],
    });
    expect(modules).toEqual(["server/a.js", "vendor/b.mjs"]);
  });
});
