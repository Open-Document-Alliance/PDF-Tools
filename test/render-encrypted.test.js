// The render check after detect_form_boxes works on the files detection reads.
// render_pdf_page and render_pdf_region read an owner-locked encrypted file's
// page geometry through the qpdf read path in memory and draw it with the
// native renderer; a file that needs a password is refused without one; the
// macOS system renderer, which draws from a copy of the page on disk, never
// takes an encrypted file. Nothing decrypted is written.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { ENCRYPTED_SYSTEM_RENDER_MESSAGE, runRendererPolicy, systemRenderGeometry } from "../server/pdfjs-worker.js";
import { validateStructuredToolResult } from "../server/output-schemas.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_ENTRY = path.join(REPO_ROOT, "vendor", "qpdf-wasm", "runtime", "qpdf.mjs");

let runtimeFactory = null;
async function encrypt(bytes, args) {
  runtimeFactory ??= (await import(RUNTIME_ENTRY)).default;
  const runtime = await runtimeFactory({ print: () => {}, printErr: () => {} });
  runtime.FS.writeFile("/in.pdf", new Uint8Array(bytes));
  try {
    runtime.callMain(["--encrypt", ...args, "--", "/in.pdf", "/out.pdf"]);
  } catch {}
  return Buffer.from(runtime.FS.readFile("/out.pdf"));
}

async function form() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.setCropBox(30, 32, 540, 720);
  page.drawText("Full name", { x: 120, y: 645, size: 8, font });
  page.drawRectangle({ x: 120, y: 618, width: 220, height: 24, borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
  return await doc.save();
}

describe("rendering encrypted files (stdio)", () => {
  let client;
  let transport;
  let directory;
  const files = {};
  const text = result => result.content.map(block => block.text ?? "").join("\n");

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "render-encrypted");
    const plain = await form();
    files.plain = path.join(directory, "plain.pdf");
    files.ownerLocked = path.join(directory, "owner-locked.pdf");
    files.ownerLockedRc4 = path.join(directory, "owner-locked-rc4.pdf");
    files.userPassword = path.join(directory, "user-password.pdf");
    await fs.writeFile(files.plain, plain);
    await fs.writeFile(files.ownerLocked, await encrypt(plain, ["--user-password=", "--owner-password=owner-secret", "--bits=256", "--modify=none"]));
    await fs.writeFile(files.ownerLockedRc4, await encrypt(plain, ["--user-password=", "--owner-password=owner-secret", "--bits=128", "--use-aes=n", "--allow-weak-crypto", "--modify=none"]));
    await fs.writeFile(files.userPassword, await encrypt(plain, ["--user-password=user-secret", "--owner-password=owner-secret", "--bits=256"]));
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state"), PDF_TOOLS_DISABLE_SYSTEM_RENDERER: "1" },
      stderr: "pipe",
    });
    client = new Client({ name: "render-encrypted-test", version: "1.0.0" });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    try {
      await client?.close();
      await transport?.close();
    } finally {
      await removeTestTempDirectory(directory);
    }
  });

  it.each([["AES-256", "ownerLocked"], ["RC4-128", "ownerLockedRc4"]])(
    "renders an owner-locked %s file natively, with the same page as the plain file",
    async (_label, key) => {
      const before = (await fs.readdir(directory)).sort();
      const plain = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: files.plain, page: 1 } });
      const locked = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: files[key], page: 1 } });
      expect(locked.isError, text(locked)).toBeFalsy();
      expect(validateStructuredToolResult("render_pdf_page", locked).isError).toBeFalsy();
      expect(locked.structuredContent.renderer).toBe("native-canvas");
      expect(locked.structuredContent.width).toBe(plain.structuredContent.width);
      expect(locked.structuredContent.height).toBe(plain.structuredContent.height);
      expect(locked.structuredContent.raw_pixel_sha256).toBe(plain.structuredContent.raw_pixel_sha256);
      const region = await client.callTool({ name: "render_pdf_region", arguments: { pdf_path: files[key], page: 1, x: 80, y: 120, width: 260, height: 60 } });
      expect(region.isError, text(region)).toBeFalsy();
      expect((await fs.readdir(directory)).sort()).toEqual(before);
    },
    60_000,
  );

  it("still refuses a file that needs a password, without one", async () => {
    const result = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: files.userPassword, page: 1 } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/password/i);
  });

  it("reports the render check as available after detecting boxes on an owner-locked file", async () => {
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: files.ownerLocked } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.render_check).toBe("available");
    expect(result.structuredContent.boxes).toEqual([expect.objectContaining({ label: "Full name" })]);
  });
});

describe("the macOS system renderer and encrypted files", () => {
  it("refuses an encrypted file before anything is written, and says why", async () => {
    const encrypted = await encrypt(await form(), ["--user-password=", "--owner-password=owner-secret", "--bits=256"]);
    await expect(systemRenderGeometry(encrypted, undefined)).rejects.toMatchObject({
      code: "PDF_RENDERER_UNAVAILABLE",
      message: ENCRYPTED_SYSTEM_RENDER_MESSAGE,
    });
    expect(ENCRYPTED_SYSTEM_RENDER_MESSAGE).toMatch(/never writes a decrypted copy/);
  });

  it("is reached only when the native renderer is unavailable, and then refuses", async () => {
    const encrypted = await encrypt(await form(), ["--user-password=", "--owner-password=owner-secret", "--bits=256"]);
    let systemCalls = 0;
    await expect(runRendererPolicy("native_with_system_fallback", {
      nativeRenderer: async () => {
        throw new Error("Canvas dependency: Cannot find native binding");
      },
      systemRenderer: async () => {
        systemCalls += 1;
        return await systemRenderGeometry(encrypted, undefined);
      },
    })).rejects.toMatchObject({ code: "PDF_RENDERER_UNAVAILABLE" });
    expect(systemCalls).toBe(1);
  });

  it("reads geometry before writing the page copy in the system renderer", async () => {
    const source = await fs.readFile(path.join(REPO_ROOT, "server", "pdfjs-worker.js"), "utf8");
    const body = source.slice(source.indexOf("async function systemRenderPage("));
    const geometry = body.indexOf("await systemRenderGeometry(bytes, password)");
    const write = body.indexOf("writeSinglePagePdf(");
    expect(geometry).toBeGreaterThan(0);
    expect(write).toBeGreaterThan(geometry);
  });
});
