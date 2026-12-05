// The render check after detect_form_boxes works on the files detection reads.
// render_pdf_page and render_pdf_region read an owner-locked encrypted file's
// page geometry through the qpdf read path in memory and draw it with the
// native renderer; a file that needs a password is refused without one; the
// macOS system renderer, which draws from a copy of the page on disk, never
// takes an encrypted file. Nothing decrypted is written.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import zlib from "node:zlib";
import { PDFDocument, PDFName, PDFRawStream, StandardFonts, rgb } from "pdf-lib";
import { validateStructuredToolResult } from "../server/output-schemas.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";
import { createPrivatePdfUnlockHarness } from "./helpers/private-pdf-unlock.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_ENTRY = path.join(REPO_ROOT, "vendor", "qpdf-wasm", "runtime", "qpdf.mjs");

let runtimeFactory = null;
async function encrypt(bytes, args) {
  runtimeFactory ??= (await import(RUNTIME_ENTRY)).default;
  const runtime = await runtimeFactory({ print: () => {}, printErr: () => {} });
  runtime.FS.writeFile("/in.pdf", new Uint8Array(bytes));
  try {
    // --allow-weak-crypto is a global option: it must come before --encrypt.
    const global = args.filter(arg => arg === "--allow-weak-crypto");
    runtime.callMain([...global, "--encrypt", ...args.filter(arg => arg !== "--allow-weak-crypto"), "--", "/in.pdf", "/out.pdf"]);
  } catch {}
  return Buffer.from(runtime.FS.readFile("/out.pdf"));
}

async function textless() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.drawRectangle({ x: 100, y: 500, width: 300, height: 200, color: rgb(0.2, 0.4, 0.6) });
  return await doc.save();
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
  let unlock;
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
    files.textlessLocked = path.join(directory, "textless-owner-locked.pdf");
    await fs.writeFile(files.textlessLocked, await encrypt(await textless(), ["--user-password=", "--owner-password=owner-secret", "--bits=256", "--modify=none"]));
    unlock = await createPrivatePdfUnlockHarness(directory);
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ...unlock.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state"), PDF_TOOLS_DISABLE_SYSTEM_RENDERER: "1" },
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

  it("tells the model to unlock, and never to use a decrypted copy, in both render tools' descriptions", async () => {
    const { tools } = await client.listTools();
    for (const name of ["render_pdf_page", "render_pdf_region"]) {
      const description = tools.find(entry => entry.name === name).description;
      expect(description, name).toContain("use unlock_pdf and enter the password in its local window");
      expect(description, name).toContain("restricts editing renders where the native renderer is available");
      expect(description, name).not.toContain("Encrypted PDFs remain unsupported");
      expect(description, name).not.toContain("unencrypted copy");
    }
  });

  it("says compare_pdfs and get_page_analysis cannot read encrypted files, and never suggests a decrypted copy", async () => {
    const { tools } = await client.listTools();
    for (const name of ["compare_pdfs", "get_page_analysis"]) {
      const description = tools.find(entry => entry.name === name).description;
      expect(description, name).toContain("This tool cannot read encrypted PDFs, even after unlock_pdf");
      expect(description, name).toContain("use read_pdf_layout, convert_pdf_to_markdown or get_pdf_info after unlock_pdf; render_pdf_page shows it where the native renderer is available");
      expect(description, name).not.toMatch(/unencrypted copy|decrypted copy|qpdf/i);
    }
  });

  it("still refuses a file that needs a password, without one", async () => {
    const result = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: files.userPassword, page: 1 } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/password/i);
  });

  it("renders a user-password file natively once the person has entered its password", async () => {
    await unlock.enter(client, files.userPassword, "user-secret");
    const plain = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: files.plain, page: 1 } });
    const unlocked = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: files.userPassword, page: 1 } });
    expect(unlocked.isError, text(unlocked)).toBeFalsy();
    expect(unlocked.structuredContent.renderer).toBe("native-canvas");
    expect(unlocked.structuredContent.raw_pixel_sha256).toBe(plain.structuredContent.raw_pixel_sha256);
    for (const response of unlock.responses) expect(response).not.toContain("user-secret");
  }, 60_000);

  it("returns page 1 as an image for an owner-locked file with no text, as for a plain one", async () => {
    // /P does not govern reads: the page-1 image fallback reads an owner-locked
    // file through the same native renderer.
    const result = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: files.textlessLocked } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.content.some(block => block.type === "image")).toBe(true);
  }, 60_000);

  it("does not parse the XMP packet to tell whether a file is encrypted", async () => {
    // A 13 KB form whose XMP opens 4 million tags that never close: the
    // encryption check reads only the trailer's /Encrypt.
    const doc = await PDFDocument.load(await form());
    const xml = Buffer.concat([Buffer.from("<x:xmpmeta xmlns:x='adobe:ns:meta/'>"), Buffer.from("<a>".repeat(4_000_000))]);
    const compressed = zlib.deflateSync(xml, { level: 9 });
    const dict = doc.context.obj({ Type: "Metadata", Subtype: "XML", Filter: "FlateDecode", Length: compressed.length });
    doc.catalog.set(PDFName.of("Metadata"), doc.context.register(PDFRawStream.of(dict, compressed)));
    const hostile = path.join(directory, "hostile-xmp.pdf");
    await fs.writeFile(hostile, await doc.save({ useObjectStreams: false }));
    const started = performance.now();
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: hostile } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.boxes).toEqual([expect.objectContaining({ label: "Full name" })]);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it("reports the render check as available after detecting boxes on an owner-locked file", async () => {
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: files.ownerLocked } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.render_check).toBe("available");
    expect(result.structuredContent.boxes).toEqual([expect.objectContaining({ label: "Full name" })]);
  });
});

describe("the macOS system renderer and encrypted files (source order)", () => {
  it("reads geometry before writing the page copy in the system renderer", async () => {
    const source = await fs.readFile(path.join(REPO_ROOT, "server", "pdfjs-worker.js"), "utf8");
    const body = source.slice(source.indexOf("async function systemRenderPage("));
    const geometry = body.indexOf("await systemRenderGeometry(bytes, password)");
    // The refusal itself is exercised through the system path in
    // test/render-encrypted-hosts.test.js.
    const write = body.indexOf("writeSinglePagePdf(");
    expect(geometry).toBeGreaterThan(0);
    expect(write).toBeGreaterThan(geometry);
  });
});

describe("a server with no page renderer (stdio)", () => {
  // On Linux, forcing the system renderer leaves no renderer at all.
  const linux = process.platform === "linux";
  let client;
  let transport;
  let directory;
  let ownerLocked;
  let textlessLocked;
  const text = result => result.content.map(block => block.text ?? "").join("\n");

  beforeAll(async () => {
    if (!linux) return;
    directory = await createTestTempDirectory(REPO_ROOT, "render-no-renderer");
    ownerLocked = path.join(directory, "owner-locked.pdf");
    await fs.writeFile(ownerLocked, await encrypt(await form(), ["--user-password=", "--owner-password=owner-secret", "--bits=256", "--modify=none"]));
    textlessLocked = path.join(directory, "textless-owner-locked.pdf");
    await fs.writeFile(textlessLocked, await encrypt(await textless(), ["--user-password=", "--owner-password=owner-secret", "--bits=256", "--modify=none"]));
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state"), PDF_TOOLS_FORCE_SYSTEM_RENDERER: "1" },
      stderr: "pipe",
    });
    client = new Client({ name: "render-no-renderer-test", version: "1.0.0" });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    if (!linux) return;
    try {
      await client?.close();
      await transport?.close();
    } finally {
      await removeTestTempDirectory(directory);
    }
  });

  it.skipIf(!linux)("says the render check cannot be done, and the render fails with its typed code", async () => {
    const detected = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: ownerLocked } });
    expect(detected.isError, text(detected)).toBeFalsy();
    expect(detected.structuredContent.render_check).toBe("unavailable");
    expect(text(detected)).toMatch(/No page renderer is available in this host/);
    // One instruction only: check against the page, never "render the page".
    expect(text(detected)).toContain("check them against the page before filling");
    expect(text(detected)).not.toContain("render the page (render_pdf_page)");
    for (const [name, args] of [
      ["render_pdf_page", { pdf_path: ownerLocked, page: 1 }],
      ["render_pdf_region", { pdf_path: ownerLocked, page: 1, x: 80, y: 120, width: 260, height: 60 }],
    ]) {
      const rendered = await client.callTool({ name, arguments: args });
      expect(rendered.isError, name).toBe(true);
      expect(rendered.structuredContent.error.code, name).toBe("PDF_RENDERER_UNAVAILABLE");
      // The typed error passes the tool's output schema unchanged.
      expect(validateStructuredToolResult(name, rendered).structuredContent.error.code, name).toBe("PDF_RENDERER_UNAVAILABLE");
    }
  });
});

describe("a server with no page renderer: read_pdf_content on a textless owner-locked file", () => {
  const linux = process.platform === "linux";
  it.skipIf(!linux)("says the page cannot be rendered here, not to check the password or use render_pdf_page", async () => {
    const directory = await createTestTempDirectory(REPO_ROOT, "render-no-renderer-content");
    const file = path.join(directory, "textless-owner-locked.pdf");
    await fs.writeFile(file, await encrypt(await textless(), ["--user-password=", "--owner-password=owner-secret", "--bits=256", "--modify=none"]));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state"), PDF_TOOLS_FORCE_SYSTEM_RENDERER: "1" },
      stderr: "pipe",
    });
    const client = new Client({ name: "render-no-renderer-content-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: file } });
      const message = result.content.map(block => block.text ?? "").join("\n");
      expect(result.isError).toBe(true);
      expect(message).toContain("Page 1 cannot be rendered in this host");
      // The renderer's own reason, so the agent knows why.
      expect(message).toContain("Page 1 cannot be rendered in this host: The requested system PDF renderer is unavailable.");
      expect(message).not.toContain("Check PDF access/password");
      expect(result.structuredContent.retry_guidance).toContain("check the page in a PDF viewer");
      expect(result.structuredContent.retry_guidance).not.toContain("password");
    } finally {
      await client.close();
      await transport.close();
      await removeTestTempDirectory(directory);
    }
  }, 60_000);
});

describe("a password-protected file where PDF.js runs in process (as in Claude Desktop)", () => {
  let client;
  let transport;
  let directory;
  let userPassword;

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "render-in-process-password");
    userPassword = path.join(directory, "user-password.pdf");
    await fs.writeFile(userPassword, await encrypt(await form(), ["--user-password=user-secret", "--owner-password=owner-secret", "--bits=256"]));
    const serverUrl = pathToFileURL(path.join(REPO_ROOT, "server", "index.js")).href;
    const bootstrap = [
      'process.type = "utility";',
      'Object.defineProperty(process.versions, "electron", { value: "test", configurable: true });',
      `await import(${JSON.stringify(serverUrl)});`,
    ].join(" ");
    transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--input-type=module", "--eval", bootstrap],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state"), PDF_TOOLS_DISABLE_SYSTEM_RENDERER: "1" },
      stderr: "pipe",
    });
    client = new Client({ name: "render-in-process-password-test", version: "1.0.0" });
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

  it("points every PDF.js read to unlock_pdf instead of PDF.js's bare message", async () => {
    for (const [name, args] of [
      ["detect_form_boxes", { pdf_path: userPassword }],
      ["read_pdf_content", { pdf_path: userPassword }],
      ["read_pdf_pages", { pdf_path: userPassword, start_page: 1, end_page: 1 }],
      ["search_pdf_text", { pdf_path: userPassword, query: "name" }],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      const message = result.content.map(block => block.text ?? "").join("\n");
      expect(result.isError, name).toBe(true);
      expect(message, name).toContain("unlock_pdf");
      expect(message, name).not.toContain("No password given");
    }
  }, 60_000);
});

describe("the render check with a forced system renderer", () => {
  it("says an encrypted file cannot be checked even when a canvas exists", async () => {
    const { createHash } = await import("node:crypto");
    const { createPdfjsSubprocessRequest } = await import("../server/pdfjs-subprocess.js");
    const { executePdfjsWorkerRequest } = await import("../server/pdfjs-worker.js");
    const directory = await createTestTempDirectory(REPO_ROOT, "render-check-forced-system");
    try {
      const file = path.join(directory, "owner-locked.pdf");
      const bytes = await encrypt(await form(), ["--user-password=", "--owner-password=owner-secret", "--bits=256", "--modify=none"]);
      await fs.writeFile(file, bytes);
      const stats = await fs.stat(file, { bigint: true });
      const { result } = await executePdfjsWorkerRequest(createPdfjsSubprocessRequest({
        operation: "detect_form_boxes",
        source: {
          canonical_path: file,
          file_identity: { device: String(stats.dev), inode: String(stats.ino) },
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size_bytes: bytes.length,
        },
        password: null,
        options: { first_page: 1, max_pages: 1, renderer_policy: "system" },
        allowedDirectories: [directory],
      }));
      expect(result.render_check).toBe("unavailable_encrypted");
    } finally {
      await removeTestTempDirectory(directory);
    }
  });
});
