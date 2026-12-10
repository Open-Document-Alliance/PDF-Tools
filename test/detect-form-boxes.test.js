// detect_form_boxes end to end over stdio: boxes come back in the MediaBox
// space fill_flat_form takes, on rotated, cropped and offset pages, and a fill
// at a detected box lands inside the printed box.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import { validateStructuredToolResult } from "../server/output-schemas.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The printed answer box, in MediaBox top-left points.
const BOX = { x: 120, y: 150, width: 220, height: 24 };

async function formPage({ rotation = 0, mediaBox = [0, 0, 612, 792], cropBox = null } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.setMediaBox(...mediaBox);
  if (cropBox) page.setCropBox(...cropBox);
  page.setRotation(degrees(rotation));
  const [mx, my, , mh] = mediaBox;
  const top = my + mh;
  page.drawText("Full name", { x: mx + BOX.x, y: top - BOX.y + 3, size: 8, font });
  page.drawRectangle({
    x: mx + BOX.x, y: top - BOX.y - BOX.height, width: BOX.width, height: BOX.height,
    borderColor: rgb(0, 0, 0), borderWidth: 0.75,
  });
  return doc.save();
}

async function textUserSpace(bytes) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loaded = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const content = await (await loaded.getPage(1)).getTextContent();
  await loaded.destroy();
  return content.items.filter(item => item.str.trim()).map(item => ({ text: item.str, x: item.transform[4], y: item.transform[5] }));
}

describe("detect_form_boxes (stdio)", () => {
  let client;
  let transport;
  let directory;
  const text = result => result.content.map(block => block.text ?? "").join("\n");

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "detect-form-boxes");
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state") },
      stderr: "pipe",
    });
    client = new Client({ name: "detect-form-boxes-test", version: "1.0.0" });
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

  const layouts = [
    ["a plain page", {}],
    ["a page whose MediaBox starts at (40, 60)", { mediaBox: [40, 60, 612, 792] }],
    ["a cropped page", { cropBox: [30, 40, 560, 720] }],
    ["a page rotated 90 degrees", { rotation: 90 }],
    ["a page rotated 180 degrees with an offset MediaBox", { rotation: 180, mediaBox: [40, 60, 612, 792] }],
    ["a page rotated 270 degrees", { rotation: 270 }],
  ];

  it.each(layouts)("returns the printed box in MediaBox space on %s, and a fill there lands inside it", async (name, layout) => {
    const input = path.join(directory, `${name.replace(/\W+/g, "-")}.pdf`);
    await fs.writeFile(input, await formPage(layout));
    const detected = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: input } });
    expect(detected.isError, text(detected)).toBeFalsy();
    expect(validateStructuredToolResult("detect_form_boxes", detected).isError).toBeFalsy();
    const boxes = detected.structuredContent.boxes;
    expect(boxes).toHaveLength(1);
    const [box] = boxes;
    expect(box).toMatchObject({ kind: "text", label: "Full name", page: 1 });
    for (const key of ["x", "y", "width", "height"]) expect(Math.abs(box[key] - BOX[key])).toBeLessThanOrEqual(1);
    expect(box.confidence).toBeGreaterThan(0);
    expect(box.confidence).toBeLessThan(1);

    const output = path.join(directory, `${name.replace(/\W+/g, "-")}-filled.pdf`);
    const filled = await client.callTool({
      name: "fill_flat_form",
      arguments: {
        pdf_path: input,
        output_path: output,
        items: [{ kind: "text", page: 1, x: box.x, y: box.y, width: box.width, height: box.height, value: "Ada Lovelace", ...box.suggested }],
      },
    });
    expect(filled.isError, text(filled)).toBeFalsy();
    const [mx, my, , mh] = layout.mediaBox ?? [0, 0, 612, 792];
    const answer = (await textUserSpace(await fs.readFile(output))).find(item => item.text === "Ada Lovelace");
    expect(answer).toBeDefined();
    expect(answer.x).toBeGreaterThanOrEqual(mx + BOX.x);
    expect(answer.x).toBeLessThan(mx + BOX.x + BOX.width);
    expect(answer.y).toBeGreaterThan(my + mh - BOX.y - BOX.height);
    expect(answer.y).toBeLessThan(my + mh - BOX.y);
  });

  it("returns a box drawn past the edge of an A4 page clipped so that fill_flat_form fills it", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([595.276, 841.89]);
    page.drawText("Reference number", { x: 420, y: 712, size: 8, font });
    page.drawRectangle({ x: 420, y: 680, width: 220, height: 24, borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
    const input = path.join(directory, "a4-past-edge.pdf");
    await fs.writeFile(input, await doc.save());
    const detected = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: input } });
    expect(detected.isError, text(detected)).toBeFalsy();
    const boxes = detected.structuredContent.boxes;
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box.x + box.width, box.id).toBeLessThanOrEqual(595.276);
    const filled = await client.callTool({
      name: "fill_flat_form",
      arguments: {
        pdf_path: input,
        output_path: path.join(directory, "a4-past-edge-filled.pdf"),
        items: boxes.map(box => ({ kind: "text", page: 1, x: box.x, y: box.y, width: box.width, height: box.height, value: "AB12", ...box.suggested })),
      },
    });
    expect(filled.isError, text(filled)).toBeFalsy();
  });

  it("labels each blank of a 'Signature ____ Date ____' line printed as one run of text by its own words", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText("Signature ______________________ Date ______________", { x: 72, y: 700, size: 10, font });
    page.drawText("Print name ______________________________", { x: 72, y: 670, size: 10, font });
    const input = path.join(directory, "signature-date-line.pdf");
    await fs.writeFile(input, await doc.save());
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: input } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.boxes.map(box => [box.kind, box.label])).toEqual([
      ["signature", "Signature"], ["date", "Date"], ["text", "Print name"],
    ]);
  });

  it("reports a page with no text and no printed lines as having no evidence", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const input = path.join(directory, "blank.pdf");
    await fs.writeFile(input, await doc.save());
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: input } });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.boxes).toEqual([]);
    expect(result.structuredContent.pages).toEqual([
      expect.objectContaining({ page: 1, evidence: "none", boxes: 0 }),
    ]);
    expect(text(result)).toContain("looks scanned");
  });

  it("calls its boxes candidates and asks for a render check", async () => {
    const input = path.join(directory, "candidates.pdf");
    await fs.writeFile(input, await formPage());
    const result = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: input } });
    expect(text(result)).toMatch(/candidate answer box/);
    expect(text(result)).toMatch(/render the page \(render_pdf_page\) and check them before filling/);
    const tools = await client.listTools();
    expect(tools.tools.find(tool => tool.name === "detect_form_boxes").description).toMatch(/candidates, not certainties/);
  });

  it("suggests an amount in Form 4562's cost column to the right, and fill_flat_form puts it there", async () => {
    const input = path.join(directory, "4562.pdf");
    await fs.copyFile(path.join(REPO_ROOT, "test/fixtures/eval/flat-forms/forms/us-irs-4562-1996.pdf"), input);
    const detected = await client.callTool({ name: "detect_form_boxes", arguments: { pdf_path: input, max_pages: 1 } });
    expect(detected.isError, text(detected)).toBeFalsy();
    expect(validateStructuredToolResult("detect_form_boxes", detected).isError).toBeFalsy();
    const line6 = detected.structuredContent.boxes.filter(box => Math.abs(box.y - 212.8) < 1);
    const cost = line6.find(box => box.label.startsWith("(b) Cost"));
    const description = line6.find(box => box.label.startsWith("(a) Description"));
    expect(cost.suggested).toMatchObject({ align: "right" });
    expect(description.suggested.align).toBeUndefined();
    expect(text(detected)).toContain(`${cost.id} text`);
    expect(text(detected)).toMatch(new RegExp(`${cost.id} [^\\n]*an amount \\(align right\\)`));

    const output = path.join(directory, "4562-filled.pdf");
    const { x, y, width, height } = cost;
    const filled = await client.callTool({
      name: "fill_flat_form",
      arguments: { pdf_path: input, output_path: output, items: [{ kind: "text", page: 1, x, y, width, height, value: "5000", ...cost.suggested }] },
    });
    expect(filled.isError, text(filled)).toBeFalsy();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loaded = await pdfjs.getDocument({ data: new Uint8Array(await fs.readFile(output)), verbosity: 0 }).promise;
    const items = (await (await loaded.getPage(1)).getTextContent()).items;
    await loaded.destroy();
    const amount = items.find(item => item.str === "5000" && Math.abs(item.transform[4] - x) < width);
    expect(amount).toBeDefined();
    // Its right end sits a few points inside the cell's right rule.
    const right = amount.transform[4] + amount.width;
    expect(right).toBeLessThan(x + width - 1);
    expect(right).toBeGreaterThan(x + width - 5);
  });
});
