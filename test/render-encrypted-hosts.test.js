// Rendering encrypted files in hosts without the native canvas, run in
// process with the canvas binding blocked (as Claude Desktop blocks it) and,
// where needed, the platform reported as macOS (where the system renderer is
// the fallback). Nothing is decrypted, and no password is asked for, only to
// be refused; the system renderer never takes an encrypted file, however its
// encryption is hidden from pdf-lib; detect_form_boxes says when the render
// check cannot be done.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

vi.mock("@napi-rs/canvas", () => {
  throw new Error("Cannot find native binding (blocked for a test)");
});
const decryptCalls = vi.hoisted(() => ({ count: 0, fail: false }));
vi.mock("../server/qpdf-decrypt.js", async importOriginal => {
  const original = await importOriginal();
  return {
    ...original,
    decryptPdfForRead: async (...args) => {
      decryptCalls.count += 1;
      if (decryptCalls.fail) throw new Error("decryption failed (simulated)");
      return await original.decryptPdfForRead(...args);
    },
  };
});

const { createPdfjsSubprocessRequest } = await import("../server/pdfjs-subprocess.js");
const { ENCRYPTED_SYSTEM_RENDER_MESSAGE, executePdfjsWorkerRequest } = await import("../server/pdfjs-worker.js");
const { renderCheckNote } = await import("../server/form-boxes.js");
const { createTestTempDirectory, removeTestTempDirectory } = await import("./helpers/temp-directory.js");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_ENTRY = path.join(REPO_ROOT, "vendor", "qpdf-wasm", "runtime", "qpdf.mjs");
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let directory;
const files = {};

let runtimeFactory = null;
async function qpdf(bytes, args) {
  runtimeFactory ??= (await import(RUNTIME_ENTRY)).default;
  const runtime = await runtimeFactory({ print: () => {}, printErr: () => {} });
  runtime.FS.writeFile("/in.pdf", new Uint8Array(bytes));
  try {
    runtime.callMain([...args, "/in.pdf", "/out.pdf"]);
  } catch {}
  return Buffer.from(runtime.FS.readFile("/out.pdf"));
}

async function request(file, operation, options) {
  const bytes = await fs.readFile(file);
  const stats = await fs.stat(file, { bigint: true });
  return createPdfjsSubprocessRequest({
    operation,
    source: {
      canonical_path: file,
      file_identity: { device: String(stats.dev), inode: String(stats.ino) },
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size_bytes: bytes.length,
    },
    password: null,
    options,
    allowedDirectories: [directory],
  });
}
const renderRegion = (file, policy) => request(file, "render_region", { height: 60, max_dimension_px: 512, page: 1, renderer_policy: policy, width: 200, x: 80, y: 120 })
  .then(executePdfjsWorkerRequest);
const render = (file, policy) => request(file, "render_page", { max_dimension_px: 512, page: 1, renderer_policy: policy, scale_override: null })
  .then(executePdfjsWorkerRequest);
const detect = (file, policy) => request(file, "detect_form_boxes", { first_page: 1, max_pages: 1, renderer_policy: policy })
  .then(executePdfjsWorkerRequest);

beforeAll(async () => {
  directory = await createTestTempDirectory(REPO_ROOT, "render-encrypted-hosts");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText("Full name", { x: 120, y: 645, size: 8, font });
  page.drawRectangle({ x: 120, y: 618, width: 220, height: 24, borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
  const plain = await doc.save();
  files.plain = path.join(directory, "plain.pdf");
  files.ownerLocked = path.join(directory, "owner-locked.pdf");
  files.userPassword = path.join(directory, "user-password.pdf");
  files.crafted = path.join(directory, "crafted.pdf");
  await fs.writeFile(files.plain, plain);
  await fs.writeFile(files.ownerLocked, await qpdf(plain, ["--encrypt", "--user-password=", "--owner-password=o", "--bits=256", "--modify=none", "--"]));
  await fs.writeFile(files.userPassword, await qpdf(plain, ["--encrypt", "--user-password=u", "--owner-password=o", "--bits=256", "--"]));
  // Encryption hidden from pdf-lib: an owner-locked file with a classic
  // cross-reference table, plus a dangling cross-reference stream without
  // /Encrypt after %%EOF that pdf-lib reads last. PDF.js follows startxref and
  // sees the encryption.
  const base = await qpdf(plain, ["--object-streams=disable", "--encrypt", "--user-password=", "--owner-password=o", "--bits=256", "--modify=none", "--"]);
  const body = zlib.deflateSync(Buffer.alloc(0));
  const dangling = Buffer.concat([
    Buffer.from(`\n9999 0 obj\n<< /Type /XRef /Size 1 /W [1 1 1] /Index [0 0] /Filter /FlateDecode /Length ${body.length} >>\nstream\n`),
    body,
    Buffer.from("\nendstream\nendobj\n"),
  ]);
  await fs.writeFile(files.crafted, Buffer.concat([base, dangling]));
  expect((await PDFDocument.load(await fs.readFile(files.crafted))).getPageCount()).toBe(1);
}, 60_000);

afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  decryptCalls.count = 0;
  decryptCalls.fail = false;
});

afterAll(async () => {
  await removeTestTempDirectory(directory);
});

const pretendMacos = () => Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });

describe("rendering an encrypted file without the native canvas", () => {
  it.each([["an owner-locked", "ownerLocked"], ["a user-password", "userPassword"], ["a crafted", "crafted"]])(
    "refuses %s file on macOS without decrypting it or asking for a password, and says why",
    async (_label, key) => {
      pretendMacos();
      const before = await fs.readdir(directory);
      await expect(render(files[key], "native_with_system_fallback")).rejects.toMatchObject({
        code: "PDF_RENDERER_UNAVAILABLE",
        message: ENCRYPTED_SYSTEM_RENDER_MESSAGE,
      });
      expect(decryptCalls.count).toBe(0);
      expect(await fs.readdir(directory)).toEqual(before);
    },
  );

  it("refuses a region of an encrypted file on macOS without decrypting it", async () => {
    pretendMacos();
    await expect(renderRegion(files.ownerLocked, "native_with_system_fallback")).rejects.toMatchObject({
      code: "PDF_RENDERER_UNAVAILABLE",
      message: ENCRYPTED_SYSTEM_RENDER_MESSAGE,
    });
    expect(decryptCalls.count).toBe(0);
  });

  it("refuses at once where no renderer exists at all, without decrypting", async () => {
    await expect(render(files.ownerLocked, "native")).rejects.toMatchObject({ code: "PDF_RENDERER_UNAVAILABLE" });
    expect(decryptCalls.count).toBe(0);
  });
});

describe("the render check detect_form_boxes reports", () => {
  it("says the render check is unavailable for an encrypted file where only the macOS renderer exists", async () => {
    pretendMacos();
    const { result } = await detect(files.ownerLocked, "native_with_system_fallback");
    expect(result.render_check).toBe("unavailable_encrypted");
    expect(renderCheckNote(result.render_check)).toMatch(/encrypted.*cannot render it in this host/s);
    const plain = await detect(files.plain, "native_with_system_fallback");
    expect(plain.result.render_check).toBe("available");
    expect(renderCheckNote(plain.result.render_check)).toBe("");
  });

  it("counts a file whose encryption pdf-lib misses, as the system renderer does", async () => {
    pretendMacos();
    const { result } = await detect(files.crafted, "native_with_system_fallback");
    expect(result.render_check).toBe("unavailable_encrypted");
  });

  it("counts a file it had to decrypt even when the decryption failed", async () => {
    pretendMacos();
    decryptCalls.fail = true;
    const { result } = await detect(files.ownerLocked, "native_with_system_fallback");
    expect(result.render_check).toBe("unavailable_encrypted");
    expect(result.pages.every(page => page.evidence === "geometry_unavailable")).toBe(true);
  });

  it("says no renderer is available where there is neither the canvas nor a system renderer", async () => {
    const { result } = await detect(files.plain, "native");
    expect(result.render_check).toBe("unavailable");
    expect(renderCheckNote(result.render_check)).toMatch(/No page renderer is available/);
  });
});
