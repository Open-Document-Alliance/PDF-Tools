import { createHash } from "node:crypto";
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFRawStream, PDFStream, PDFString, StandardFonts } from "pdf-lib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool } from "../remote/server.mjs";
import { buildIncrementalUpdate, snapshotIndirectObjects } from "../server/incremental-update.js";

// Every hosted tool that returns a PDF saves through remote/live-save.mjs. A
// value the input once held, and then replaced, must not be anywhere in the
// output: not in an orphaned appearance stream, not in a field dictionary an
// earlier writer left behind, and not in replaced document metadata.

const OLD = "SUPERSEDED-VALUE-7Q4";
const CURRENT = "CURRENT-VALUE-K2M";
const NEW = "REPLACEMENT-VALUE-X9P";
const OLD_KEYWORDS = "SUPERSEDED-KEYWORDS-3RT";
const OLD_TITLE = "SUPERSEDED-TITLE-8WD";

const forms = (text) => {
  const ascii = Buffer.from(text, "latin1");
  const utf16 = Buffer.from(text, "utf16le").swap16();
  return [ascii, Buffer.from(ascii.toString("hex").toUpperCase()), Buffer.from(ascii.toString("hex")), Buffer.from(utf16.toString("hex").toUpperCase()), Buffer.from(utf16.toString("hex"))];
};

/** Where `text` appears: in the raw bytes, a decoded stream, or a decoded string. Empty when nowhere. */
async function locate(bytes, text) {
  const needles = forms(text);
  const found = [];
  const contains = buffer => needles.some(needle => buffer.includes(needle));
  if (contains(Buffer.from(bytes))) found.push("raw bytes");
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  const stringHit = value => {
    if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText().includes(text);
    if (value instanceof PDFDict) return [...value.values()].some(stringHit);
    if (value instanceof PDFArray) return value.asArray().some(stringHit);
    return false;
  };
  for (const [ref, object] of document.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream) {
      let decoded = null;
      try { decoded = Buffer.from(decodePDFRawStream(object).decode()); } catch { decoded = Buffer.from(object.contents); }
      if (contains(decoded)) found.push(`stream ${ref}`);
    } else if (object instanceof PDFStream && contains(Buffer.from(object.getContents()))) {
      found.push(`stream ${ref}`);
    }
    if (stringHit(object instanceof PDFStream ? object.dict : object)) found.push(`string ${ref}`);
  }
  return found;
}

async function syntheticForm() {
  const document = await PDFDocument.create();
  const page = document.addPage([612, 792]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText("Synthetic form for PDF Tools tests. No legal effect.", { x: 72, y: 720, size: 12, font });
  const field = document.getForm().createTextField("name");
  field.setText(OLD);
  field.addToPage(page, { x: 72, y: 600, width: 260, height: 24 });
  document.setTitle(OLD_TITLE);
  document.setKeywords([OLD_KEYWORDS]);
  return document.save({ useObjectStreams: false });
}

const currentInfo = document => document.context.register(document.context.obj({ Title: PDFString.of("Current title"), Keywords: PDFString.of(OLD_KEYWORDS) }));

/** The field was OLD and is now CURRENT, and the Info dictionary was replaced, rewritten by plain pdf-lib, which keeps both earlier objects. */
async function rewrittenSource() {
  const document = await PDFDocument.load(await syntheticForm(), { updateMetadata: false });
  document.getForm().getTextField("name").setText(CURRENT);
  document.context.trailerInfo.Info = currentInfo(document);
  return Buffer.from(await document.save());
}

/** The same change appended as a second revision that also replaces the Info dictionary, leaving the earlier one unreferenced. */
async function appendedSource() {
  const first = await syntheticForm();
  const revised = await PDFDocument.load(first, { updateMetadata: false });
  const snapshot = snapshotIndirectObjects(revised, first);
  const form = revised.getForm();
  form.getTextField("name").setText(CURRENT);
  form.updateFieldAppearances(form.getDefaultFont());
  revised.context.trailerInfo.Info = currentInfo(revised);
  await revised.flush();
  return Buffer.from(buildIncrementalUpdate(revised, first, snapshot).bytes);
}

const success = result => { expect(result.isError, JSON.stringify(result.content)).toBeFalsy(); return result.structuredContent; };
const output = result => Buffer.from(success(result).pdf_base64, "base64");
const fieldValue = async bytes => (await PDFDocument.load(bytes)).getForm().getTextField("name").getText();

const SOURCES = [["a rewritten file", rewrittenSource], ["a file with an appended revision", appendedSource]];

describe.each(SOURCES)("from %s", (_, build) => {
  let source;
  let base64;
  beforeAll(async () => {
    source = await build();
    base64 = source.toString("base64");
  });
  const gone = async bytes => {
    expect(await locate(bytes, OLD)).toEqual([]);
    expect(await locate(bytes, OLD_TITLE)).toEqual([]);
  };

  it("the check finds the earlier values in the input", async () => {
    expect(await locate(source, OLD)).not.toEqual([]);
    expect(await locate(source, OLD_TITLE)).not.toEqual([]);
    expect(await locate(source, CURRENT)).not.toEqual([]);
  });

  it("fill_form", async () => {
    const bytes = output(await callTool("fill_form", { pdf_base64: base64, fields: { name: NEW } }));
    expect(await fieldValue(bytes)).toBe(NEW);
    expect(await locate(bytes, NEW)).not.toEqual([]);
    expect(await locate(bytes, CURRENT)).toEqual([]);
    await gone(bytes);
  });

  it("fill_form followed by flatten_form", async () => {
    const filled = output(await callTool("fill_form", { pdf_base64: base64, fields: { name: NEW } }));
    const bytes = output(await callTool("flatten_form", { pdf_base64: filled.toString("base64") }));
    expect((await PDFDocument.load(bytes)).getForm().getFields()).toEqual([]);
    expect(await locate(bytes, NEW)).not.toEqual([]);
    expect(await locate(bytes, CURRENT)).toEqual([]);
    await gone(bytes);
  });

  it("flatten_form", async () => {
    const bytes = output(await callTool("flatten_form", { pdf_base64: base64 }));
    expect(await locate(bytes, CURRENT)).not.toEqual([]);
    await gone(bytes);
  });

  it("apply_signature, which also replaces the Keywords", async () => {
    const bytes = output(await callTool("apply_signature", {
      pdf_base64: base64, display_name: "Synthetic Signer", page: 1, x: 72, y: 650, width: 200, height: 40,
      intent_statement: "Synthetic test only, no legal effect. I request this simulated visible stamp.",
      confirmed_at: new Date().toISOString(),
    }));
    expect(await fieldValue(bytes)).toBe(CURRENT);
    expect(await locate(bytes, OLD_KEYWORDS)).toEqual([]);
    await gone(bytes);
  });

  it("rotate_pdf_pages", async () => {
    const bytes = output(await callTool("rotate_pdf_pages", { pdf_base64: base64, page_numbers: [1], rotation: 90 }));
    expect((await PDFDocument.load(bytes)).getPage(0).getRotation().angle).toBe(90);
    expect(await fieldValue(bytes)).toBe(CURRENT);
    await gone(bytes);
  });

  it("select_pdf_pages", async () => {
    await gone(output(await callTool("select_pdf_pages", { pdf_base64: base64, page_numbers: [1] })));
  });

  describe("Lumin preparation", () => {
    const PREVIOUS = process.env.PDF_TOOLS_SIGN_SEALING_KEYS;
    beforeAll(() => { process.env.PDF_TOOLS_SIGN_SEALING_KEYS = `t1:${"d".repeat(64)}`; });
    afterAll(() => { if (PREVIOUS === undefined) delete process.env.PDF_TOOLS_SIGN_SEALING_KEYS; else process.env.PDF_TOOLS_SIGN_SEALING_KEYS = PREVIOUS; });
    const plan = pdf_base64 => ({
      pdf_base64,
      title: "Synthetic signing test",
      expires_at: new Date(Date.now() + 48 * 3600_000).toISOString(),
      signers: [{ participant_id: "signer-1", name: "Synthetic Signer", email_address: "synthetic.signer@example.com" }],
      signature_locations: [{ participant_id: "signer-1", page: 1, x: 150, y: 640, width: 200, height: 40 }],
    });
    const context = { lumin: { accessToken: "synthetic-token", fetchImpl: async () => { throw new Error("no network in this test"); } } };

    it("prepare_lumin_request, deterministically", async () => {
      const first = output(await callTool("prepare_lumin_request", plan(base64), context));
      const second = output(await callTool("prepare_lumin_request", plan(base64), context));
      expect(createHash("sha256").update(first).digest("hex")).toBe(createHash("sha256").update(second).digest("hex"));
      expect(await fieldValue(first)).toBe(CURRENT);
      await gone(first);
    });
  });
});
