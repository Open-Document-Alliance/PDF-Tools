// detect_form_boxes on the pages that are easy to get wrong: forms whose print
// reads upright only as the rotated page is displayed, cropped and encrypted
// pages, pages that print more than is read, pages whose text all runs
// sideways, UserUnit pages and very large pages. Each box must land, through
// fill_flat_form, where a person sees it.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  PDFDocument, PDFName, PDFNumber, StandardFonts, concatTransformationMatrix, degrees,
  popGraphicsState, pushGraphicsState, rgb,
} from "pdf-lib";
import { validateStructuredToolResult } from "../server/output-schemas.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_ENTRY = path.join(REPO_ROOT, "vendor", "qpdf-wasm", "runtime", "qpdf.mjs");
const W = 612;
const H = 792;

// Display (bottom-left origin) to page space, for a 612 x 792 MediaBox at the
// origin shown with /Rotate `rotation`.
const DISPLAY_TO_PAGE = {
  90: [0, 1, -1, 0, W, 0],
  180: [-1, 0, 0, -1, W, H],
  270: [0, -1, 1, 0, 0, H],
};

// A form drawn upright as displayed: a label and a ruled box, in display
// coordinates (top-left origin), mapped onto the rotated page.
async function displayUprightForm(rotation, { cropBox = null } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([W, H]);
  page.setRotation(degrees(rotation));
  if (cropBox) page.setCropBox(...cropBox);
  const displayHeight = rotation === 180 ? H : W;
  const box = { x: 140, y: 160, width: 200, height: 22 };
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...DISPLAY_TO_PAGE[rotation]));
  page.drawText("Full name", { x: box.x, y: displayHeight - box.y + 3, size: 8, font });
  page.drawRectangle({
    x: box.x, y: displayHeight - box.y - box.height, width: box.width, height: box.height,
    borderColor: rgb(0, 0, 0), borderWidth: 0.75,
  });
  page.pushOperators(popGraphicsState());
  // The printed box in page space, top-left MediaBox points.
  const [a, b, c, d, e, f] = DISPLAY_TO_PAGE[rotation];
  const corners = [[box.x, displayHeight - box.y], [box.x + box.width, displayHeight - box.y - box.height]]
    .map(([u, v]) => [a * u + c * v + e, b * u + d * v + f]);
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const expected = { x: Math.min(...xs), y: H - Math.max(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  return { bytes: await doc.save(), expected, displayBox: box };
}

let runtimeFactory = null;
async function encryptOwnerLocked(bytes) {
  runtimeFactory ??= (await import(RUNTIME_ENTRY)).default;
  const runtime = await runtimeFactory({ print: () => {}, printErr: () => {} });
  runtime.FS.writeFile("/in.pdf", new Uint8Array(bytes));
  try {
    runtime.callMain(["--encrypt", "--user-password=", "--owner-password=owner-secret", "--bits=256", "--modify=none", "--", "/in.pdf", "/out.pdf"]);
  } catch {}
  return Buffer.from(runtime.FS.readFile("/out.pdf"));
}

describe("detect_form_boxes on difficult pages (stdio)", () => {
  let client;
  let transport;
  let directory;
  const text = result => result.content.map(block => block.text ?? "").join("\n");
  const detect = async (name, bytes) => {
    const file = path.join(directory, name);
    await fs.writeFile(file, bytes);
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: file } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(validateStructuredToolResult("detect_form_boxes", result).isError).toBeFalsy();
    return { file, result };
  };

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "detect-form-boxes-pages");
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state") },
      stderr: "pipe",
    });
    client = new Client({ name: "detect-form-boxes-pages-test", version: "1.0.0" });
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

  it.each([
    ["90", 90, {}],
    ["180", 180, {}],
    ["270", 270, {}],
    ["90 with a CropBox", 90, { cropBox: [20, 30, 560, 740] }],
  ])("returns a box on a page displayed at %s degrees that fill_flat_form fills upright inside it", async (name, rotation, options) => {
    const { bytes, expected } = await displayUprightForm(rotation, options);
    const { file, result } = await detect(`display-upright-${name.replace(/\W+/g, "-")}.pdf`, bytes);
    const [box] = result.structuredContent.boxes;
    expect(result.structuredContent.boxes).toHaveLength(1);
    expect(box).toMatchObject({ kind: "text", label: "Full name" });
    for (const key of ["x", "y", "width", "height"]) expect(Math.abs(box[key] - expected[key]), key).toBeLessThanOrEqual(1);
    expect(box.suggested.rotate).toBe(rotation);

    const output = path.join(directory, `display-upright-${name.replace(/\W+/g, "-")}-filled.pdf`);
    const filled = await client.callTool({
      name: "fill_flat_form",
      arguments: { pdf_path: file, output_path: output, items: [{ kind: "text", page: 1, x: box.x, y: box.y, width: box.width, height: box.height, value: "Ada Lovelace", ...box.suggested }] },
    });
    expect(filled.isError, text(filled)).toBeFalsy();

    // Read back as displayed: the answer reads upright and sits in the box.
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loaded = await pdfjs.getDocument({ data: new Uint8Array(await fs.readFile(output)), verbosity: 0 }).promise;
    const page = await loaded.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const items = (await page.getTextContent()).items;
    await loaded.destroy();
    const answer = items.find(item => item.str === "Ada Lovelace");
    const [a, b, , , e, f] = pdfjs.Util.transform(viewport.transform, answer.transform);
    expect(a).toBeGreaterThan(0);
    expect(Math.abs(b)).toBeLessThan(0.01 * a);
    const corners = [[box.x, H - box.y], [box.x + box.width, H - box.y - box.height]]
      .map(([x, y]) => viewport.convertToViewportPoint(x, y));
    const left = Math.min(corners[0][0], corners[1][0]);
    const right = Math.max(corners[0][0], corners[1][0]);
    const top = Math.min(corners[0][1], corners[1][1]);
    const bottom = Math.max(corners[0][1], corners[1][1]);
    expect(e).toBeGreaterThanOrEqual(left);
    expect(e).toBeLessThan(right);
    expect(f).toBeGreaterThan(top);
    expect(f).toBeLessThanOrEqual(bottom);
  });

  it("places boxes right on an owner-locked encrypted page with a CropBox", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([W, H]);
    page.setCropBox(30, 32, 540, 720);
    page.drawText("Full name", { x: 120, y: H - 150 + 3, size: 8, font });
    page.drawRectangle({ x: 120, y: H - 150 - 24, width: 220, height: 24, borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
    const encrypted = await encryptOwnerLocked(await doc.save());
    const { result } = await detect("owner-locked-cropped.pdf", encrypted);
    expect(result.structuredContent.boxes).toEqual([
      expect.objectContaining({ kind: "text", label: "Full name", x: 120, y: 150, width: 220, height: 24 }),
    ]);
  });

  it("says when a page prints more lines and boxes than are read", { timeout: 60_000 }, async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([W, H]);
    // More boxes than detection reads in a page (FORM_BOX_EVIDENCE_LIMITS).
    for (let index = 0; index < 4200; index += 1) {
      page.drawRectangle({ x: 20 + (index % 70) * 8, y: 40 + Math.floor(index / 70) * 11.5, width: 6, height: 6, borderColor: rgb(0, 0, 0), borderWidth: 0.3 });
    }
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText("Tick each that applies", { x: 20, y: 760, size: 9, font });
    const { result } = await detect("many-boxes.pdf", await doc.save());
    expect(result.structuredContent.pages[0].evidence_truncated).toBe(true);
    expect(text(result)).toMatch(/printed more lines and boxes than are read \(4,096 boxes, 8,192 lines a page\)/);
  });

  it("does not call a page whose text all runs sideways scanned", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([W, H]);
    page.drawText("Name", { x: 100, y: 300, size: 10, font, rotate: degrees(90) });
    page.drawRectangle({ x: 90, y: 320, width: 20, height: 200, borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
    const { result } = await detect("sideways.pdf", await doc.save());
    expect(result.structuredContent.pages[0].evidence).toBe("no_upright_text");
    expect(text(result)).toMatch(/runs sideways/);
    expect(text(result)).not.toMatch(/looks scanned/);
    expect(text(result)).not.toMatch(/Pass each confirmed box/);
  });

  it("suggests a font size in the page's own points on a UserUnit page", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([306, 396]);
    page.node.set(PDFName.of("UserUnit"), PDFNumber.of(2));
    // The label is 6 points in the page's own units (12 as displayed); the
    // suggested size belongs to the page's units, as fill_flat_form draws in.
    page.drawText("Full name", { x: 60, y: 396 - 75 + 2, size: 6, font });
    page.drawRectangle({ x: 60, y: 396 - 75 - 20, width: 150, height: 20, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
    const { result } = await detect("user-unit.pdf", await doc.save());
    const [box] = result.structuredContent.boxes;
    expect(box).toMatchObject({ kind: "text", x: 60, y: 75, width: 150, height: 20 });
    expect(box.suggested.font_size).toBeLessThanOrEqual(6.5);
  });

  it("does not fail on a page too large to render at twice its size", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([2384, 3370]);
    page.drawText("Full name", { x: 200, y: 3000 + 3, size: 12, font });
    page.drawRectangle({ x: 200, y: 3000 - 30, width: 400, height: 30, borderColor: rgb(0, 0, 0), borderWidth: 1 });
    const { result } = await detect("a0.pdf", await doc.save());
    expect(["used", "page_too_large"]).toContain(result.structuredContent.pages[0].raster);
    expect(result.structuredContent.boxes).toEqual([expect.objectContaining({ label: "Full name" })]);
  }, 60_000);

  it("finds the same boxes on a UserUnit 2 copy of a form as on the form", async () => {
    const source = await fs.readFile(path.join(REPO_ROOT, "test/fixtures/eval/flat-forms/forms/us-irs-1040se-1996.pdf"));
    const doc = await PDFDocument.load(source);
    for (const page of doc.getPages()) page.node.set(PDFName.of("UserUnit"), PDFNumber.of(2));
    const plain = (await detect("user-unit-plain.pdf", source)).result.structuredContent;
    const scaled = (await detect("user-unit-2.pdf", await doc.save())).result.structuredContent;
    const key = box => [box.page, box.kind, box.x.toFixed(1), box.y.toFixed(1), box.width.toFixed(1), box.height.toFixed(1)].join(",");
    expect(scaled.boxes.map(key)).toEqual(plain.boxes.map(key));
  }, 60_000);

  it("reads from first_page", async () => {
    const source = await fs.readFile(path.join(REPO_ROOT, "test/fixtures/eval/flat-forms/forms/us-irs-1040se-1996.pdf"));
    const file = path.join(directory, "first-page.pdf");
    await fs.writeFile(file, source);
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: file, first_page: 2, max_pages: 1 } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ first_page: 2, last_page_read: 2, pages_read: 1, stopped: "none" });
    expect(new Set(result.structuredContent.boxes.map(box => box.page))).toEqual(new Set([2]));
  }, 60_000);

  it("answers on a long dense document at the default page limit, saying where it stopped if it did", async () => {
    // Ten pages of 6,000 small boxes and 12,000 short rules each: more than a
    // page reads, so each page is cut at the evidence limits.
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      const page = doc.addPage([612, 792]);
      page.drawText("Name:", { x: 10, y: 780, size: 8, font });
      for (let index = 0; index < 6000; index += 1) {
        page.drawRectangle({ x: 10 + (index % 80) * 7, y: 20 + Math.floor(index / 80) * 9, width: 5, height: 5, borderColor: rgb(0, 0, 0), borderWidth: 0.2 });
      }
      for (let index = 0; index < 12000; index += 1) {
        page.drawLine({ start: { x: 5 + (index % 120) * 5, y: 5 + Math.floor(index / 120) * 7.5 }, end: { x: 8 + (index % 120) * 5, y: 5 + Math.floor(index / 120) * 7.5 }, thickness: 0.2 });
      }
    }
    const file = path.join(directory, "dense-ten.pdf");
    await fs.writeFile(file, await doc.save({ useObjectStreams: false }));
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: file } });
    expect(result.isError, text(result)).toBeFalsy();
    const content = result.structuredContent;
    expect(content.pages_read).toBeGreaterThanOrEqual(1);
    if (content.stopped === "none") expect(content.pages_read).toBe(10);
    else expect(text(result)).toContain(`first_page ${content.last_page_read + 1}`);
    expect(content.boxes.length).toBeLessThanOrEqual(50_000);

    // Fourteen pages hold more than one call's 50,000 boxes, so asking for all
    // of them always stops early (at the box limit, or the time limit on a slow
    // machine), and the reply the agent reads says where to continue.
    const more = await PDFDocument.load(await doc.save({ useObjectStreams: false }));
    for (const copy of await more.copyPages(more, [0, 1, 2, 3])) more.addPage(copy);
    const fourteen = path.join(directory, "dense-fourteen.pdf");
    await fs.writeFile(fourteen, await more.save({ useObjectStreams: false }));
    const stopped = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: fourteen, max_pages: 14 } });
    expect(stopped.isError, text(stopped)).toBeFalsy();
    expect(stopped.structuredContent.total_pages).toBe(14);
    expect(stopped.structuredContent.stopped).not.toBe("none");
    expect(stopped.structuredContent.last_page_read).toBeLessThan(14);
    expect(text(stopped)).toContain(`Stopped after page ${stopped.structuredContent.last_page_read}`);
    expect(text(stopped)).toContain(`Call again with first_page ${stopped.structuredContent.last_page_read + 1} to read on.`);
  }, 240_000);
});
