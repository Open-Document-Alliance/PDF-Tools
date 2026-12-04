// fill_flat_form end to end over stdio: one call places text, dates and marks
// on a flat form in one write, reports every item and the size it used, and
// writes nothing when any item cannot be placed.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { validateStructuredToolResult } from "../server/output-schemas.js";
import { keepsPrefix } from "../server/incremental-update.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function flatForm() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText("Full name:", { x: 50, y: 692, size: 9, font });
  page.drawLine({ start: { x: 110, y: 692 }, end: { x: 410, y: 692 }, thickness: 0.5 });
  page.drawText("Date:", { x: 50, y: 662, size: 9, font });
  page.drawText("Married?  Yes [ ]  No [ ]", { x: 50, y: 632, size: 9, font });
  return doc.save();
}

const ITEMS = [
  { kind: "text", page: 1, x: 110, y: 86, width: 300, height: 14, value: "Nguyễn Thị Minh Khai", valign: "baseline" },
  { kind: "date", page: 1, x: 110, y: 118, width: 120, height: 14, value: "2026-12-03", format: "DD/MM/YYYY" },
  { kind: "mark", page: 1, x: 118, y: 152, width: 8, height: 8, mark: "tick" },
];

async function pageText(bytes) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loaded = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const content = await (await loaded.getPage(1)).getTextContent();
  await loaded.destroy();
  return content.items.map(item => item.str).filter(text => text.trim());
}

describe("fill_flat_form (stdio)", () => {
  let client;
  let transport;
  let directory;

  const call = args => client.callTool({ name: "fill_flat_form", arguments: args });
  const text = result => result.content.map(block => block.text ?? "").join("\n");

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "fill-flat-form");
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state") },
      stderr: "pipe",
    });
    client = new Client({ name: "fill-flat-form-test", version: "1.0.0" });
    await client.connect(transport);
  }, 30_000);

  afterAll(async () => {
    try {
      await client?.close();
      await transport?.close();
    } finally {
      await removeTestTempDirectory(directory);
    }
  });

  it("places every item in one appended update and reports the size used", async () => {
    const source = await flatForm();
    const input = path.join(directory, "form.pdf");
    const output = path.join(directory, "form-filled.pdf");
    await fs.writeFile(input, source);
    const result = await call({ pdf_path: input, output_path: output, items: ITEMS });
    expect(result.isError, text(result)).toBeFalsy();
    expect(validateStructuredToolResult("fill_flat_form", result).isError).toBeFalsy();
    expect(result.structuredContent.save_mode).toBe("incremental");
    expect(result.structuredContent.placed).toEqual([
      { index: 0, kind: "text", page: 1, text: "Nguyễn Thị Minh Khai", characters: 20, font_size: 9.8, lines: 1, fit: "as_requested" },
      { index: 1, kind: "date", page: 1, text: "03/12/2026", characters: 10, font_size: 9.8, lines: 1, fit: "as_requested" },
      { index: 2, kind: "mark", page: 1, mark: "tick" },
    ]);
    expect(text(result)).toContain("Placed 3 items on the form.");
    expect(text(result)).toContain('text "Nguyễn Thị Minh Khai", page 1, 9.8 pt');
    const written = await fs.readFile(output);
    expect(keepsPrefix(written, source)).toBe(true);
    // One appended revision for the whole call.
    expect(written.toString("latin1").match(/%%EOF/g).length).toBe(Buffer.from(source).toString("latin1").match(/%%EOF/g).length + 1);
    const words = await pageText(written);
    expect(words).toContain("Nguyễn Thị Minh Khai");
    expect(words).toContain("03/12/2026");
  });

  it("writes nothing when one item cannot be placed, and names that item", async () => {
    const input = path.join(directory, "refused.pdf");
    const output = path.join(directory, "refused-out.pdf");
    await fs.writeFile(input, await flatForm());
    const result = await call({
      pdf_path: input,
      output_path: output,
      items: [...ITEMS, { kind: "text", page: 1, x: 600, y: 100, width: 50, height: 14, value: "off the page" }],
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/items\[3\]: the box .* falls outside page 1/);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses an invalid item before reading the document", async () => {
    const result = await call({
      pdf_path: path.join(directory, "does-not-matter.pdf"),
      output_path: path.join(directory, "x.pdf"),
      items: [{ kind: "date", page: 1, x: 1, y: 1, width: 50, height: 14, value: "03/12/2026" }],
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/items\[0\]: 'value' must be a real date written YYYY-MM-DD/);
  });

  it("places the slowest call it accepts in one write, well inside the worker's time", async () => {
    const input = path.join(directory, "large.pdf");
    const output = path.join(directory, "large-out.pdf");
    await fs.writeFile(input, await flatForm());
    const letters = "abcdefghijklmnopqrstuvwxyzĂẶỊỖбΩ";
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const items = Array.from({ length: 60 }, () => ({
      kind: "text", page: 1, x: 10, y: 10, width: 590, height: 140, fit: "wrap",
      value: Array.from({ length: 1000 }, () => letters[Math.floor(random() * letters.length)]).join(""),
    }));
    const started = Date.now();
    const result = await call({ pdf_path: input, output_path: output, items });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.placed).toHaveLength(60);
    expect(result.structuredContent.placed[0]).toMatchObject({ characters: 1000, text: expect.stringMatching(/\.\.\.$/) });
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 60_000);

  it("returns a reply larger than a pipe's buffer whole (300 items with long three-byte previews)", async () => {
    const input = path.join(directory, "wide-reply.pdf");
    const output = path.join(directory, "wide-reply-out.pdf");
    await fs.writeFile(input, await flatForm());
    const items = Array.from({ length: 300 }, (_, index) => ({
      kind: "text", page: 1, x: 10, y: 10 + (index % 40) * 18, width: 590, height: 16, value: `${index} ${"ỗ".repeat(150)}`,
    }));
    const result = await call({ pdf_path: input, output_path: output, items });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.placed).toHaveLength(300);
    expect(Buffer.byteLength(JSON.stringify(result.structuredContent))).toBeGreaterThan(100_000);
  }, 60_000);

  it("edits a document in place, keeping a backup", async () => {
    const input = path.join(directory, "in-place.pdf");
    await fs.writeFile(input, await flatForm());
    const result = await call({ pdf_path: input, output_path: input, items: [ITEMS[2]] });
    expect(result.isError, text(result)).toBeFalsy();
    expect(text(result)).toContain("Original backed up to:");
    expect(result.structuredContent.placed).toEqual([{ index: 0, kind: "mark", page: 1, mark: "tick" }]);
  });
});
