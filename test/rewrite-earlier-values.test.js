// A rewrite writes only the live document: no value the document no longer
// shows, whether in an appearance stream an edit replaced or in an object an
// earlier revision left unreferenced. Every mutation runs here on a
// file whose history holds sentinel values, and each output is searched for
// them: in the raw bytes, in every inflated stream, in a walk of every object
// pdf-lib parses, and (where the qpdf command is installed) in a qpdf --qdf
// walk. A rewrite must not contain them. An appended update keeps the
// earlier revision by design, so it still does, and the test says so.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFStream,
  PDFString,
  decodePDFRawStream,
} from "pdf-lib";
import { buildIncrementalUpdate, snapshotIndirectObjects } from "../server/incremental-update.js";
import { dropUnreferencedObjects } from "../server/helpers.js";
import { enforceSafeParsedPdfGraph, executePdfLibMutationRequest } from "../server/pdf-lib-worker.js";

const EARLIER_FIELD = "EARLIER-FIELD-SENTINEL-41";
const EARLIER_TITLE = "EARLIER-TITLE-SENTINEL-73";
const CURRENT_FIELD = "CURRENT-FIELD-SENTINEL-58";
const PLACEMENT = { page: 1, x: 50, y: 50, width: 120, height: 40 };

function hasQpdf() {
  try {
    execFileSync("qpdf", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const QPDF = hasQpdf();
const roots = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

/**
 * Whether a value appears in a PDF: in the raw bytes or any inflated stream,
 * as Latin-1 text or as a Latin-1 or UTF-16BE hex string (pdf-lib writes a
 * field value as UTF-16BE hex and keeps most objects in compressed object
 * streams, so a plain byte search alone would miss it).
 */
function needlesFor(value) {
  const latin = Buffer.from(value, "latin1");
  const utf16 = Buffer.from(value, "utf16le").swap16();
  return [value, latin.toString("hex"), utf16.toString("hex")]
    .flatMap(needle => [needle, needle.toUpperCase()]);
}

function findsValue(bytes, value) {
  const needles = needlesFor(value);
  const text = bytes.toString("latin1");
  const haystacks = [text];
  const streamPattern = /stream\r?\n/g;
  let match;
  while ((match = streamPattern.exec(text)) !== null) {
    const start = match.index + match[0].length;
    const end = text.indexOf("endstream", start);
    if (end < 0) break;
    try {
      haystacks.push(inflateSync(bytes.subarray(start, end)).toString("latin1"));
    } catch {
      // Not a Flate stream, or not one that ends where endstream begins.
    }
  }
  return haystacks.some(haystack => needles.some(needle => haystack.includes(needle)));
}

/**
 * The same search over every indirect object pdf-lib parses from the output,
 * referenced or not: decoded string values, and every stream decoded through
 * its filters. Runs everywhere; the qpdf walk below needs the qpdf command.
 */
async function objectWalkFindsValue(bytes, value) {
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  // A content stream draws text as a hex string in the font's encoding.
  const needles = needlesFor(value);
  const found = text => typeof text === "string" && needles.some(needle => text.includes(needle));
  const pending = [];
  for (const [, object] of document.context.enumerateIndirectObjects()) pending.push(object);
  while (pending.length > 0) {
    const object = pending.pop();
    if (object instanceof PDFString || object instanceof PDFHexString) {
      if (found(object.decodeText())) return true;
    } else if (object instanceof PDFStream) {
      pending.push(object.dict);
      try {
        if (found(Buffer.from(decodePDFRawStream(object).decode()).toString("latin1"))) return true;
      } catch {
        // A filter pdf-lib does not decode; the raw search covers its bytes.
      }
    } else if (object instanceof PDFDict) {
      for (const entry of object.values()) pending.push(entry);
    } else if (object instanceof PDFArray) {
      for (const entry of object.asArray()) pending.push(entry);
    }
  }
  return false;
}

/** The same search over qpdf's uncompressed, one-object-per-entry rewrite. */
async function qpdfWalkFindsValue(bytes, value, directory) {
  const input = path.join(directory, `walk-${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}.pdf`);
  const output = `${input}.qdf`;
  await fs.writeFile(input, bytes);
  execFileSync("qpdf", ["--qdf", "--object-streams=disable", "--decode-level=all", input, output], { stdio: "ignore" });
  return findsValue(await fs.readFile(output), value);
}

/**
 * A two-page form whose first revision held EARLIER_FIELD in field "Name"
 * (value and appearance) and EARLIER_TITLE in its Info dictionary. A second,
 * appended revision set "Name" to CURRENT_FIELD, which pdf-lib draws in a new
 * appearance object, and points the trailer at a new Info dictionary, so the
 * earlier appearance and Info are left unreferenced.
 */
async function fileWithHistory() {
  const document = await PDFDocument.create();
  document.addPage([612, 792]);
  document.addPage([612, 792]);
  document.setTitle(EARLIER_TITLE);
  const field = document.getForm().createTextField("Name");
  field.addToPage(document.getPage(0), { x: 50, y: 700, width: 300, height: 20 });
  field.setText(EARLIER_FIELD);
  // The earlier appearance also points at an object that does not exist (a
  // standards-defined null). Once the next revision leaves it unreferenced, it
  // must still go.
  document.getForm().updateFieldAppearances();
  const earlierAppearance = document.context.lookup(
    field.acroField.getWidgets()[0].getNormalAppearance(),
  );
  const resources = earlierAppearance.dict.lookup(PDFName.of("Resources"), PDFDict);
  resources.set(PDFName.of("ExtGState"), document.context.obj({ G1: document.context.nextRef() }));
  const first = new Uint8Array(await document.save({ useObjectStreams: false, updateFieldAppearances: false }));
  const revised = await PDFDocument.load(first, { updateMetadata: false });
  const snapshot = snapshotIndirectObjects(revised, first);
  const form = revised.getForm();
  form.getTextField("Name").setText(CURRENT_FIELD);
  form.updateFieldAppearances(form.getDefaultFont());
  const info = revised.context.register(revised.context.obj({ Title: PDFString.of("Current Title") }));
  revised.context.trailerInfo.Info = info;
  // Write the embedded font, or the new appearance would point at nothing.
  await revised.flush();
  return Buffer.from(buildIncrementalUpdate(revised, first, snapshot).bytes);
}

const OPERATIONS = [
  // [operation, options, expected save: "rewrite" | "incremental", sources]
  ["fill_pdf", { field_data: { Name: "Corrected" } }, "rewrite"],
  ["fill_with_profile", { field_data: { Name: "Corrected" } }, "rewrite"],
  ["bulk_fill_from_csv", { records: [{ Name: "Row one" }, { Name: "Row two" }] }, "rewrite"],
  ["set_pdf_metadata", {
    edits: { title: "Retitled" }, modification_at: "2026-11-28T08:00:00.000Z", save_mode: "rewrite",
  }, "rewrite"],
  ["set_pdf_metadata", {
    edits: { title: "Retitled" }, modification_at: "2026-11-28T08:00:00.000Z", save_mode: "incremental",
  }, "incremental"],
  ["merge_pdfs", {}, "rewrite", 2],
  ["split_pdf", { page_ranges: "1,2" }, "rewrite"],
  ["rotate_pdf_pages", { degrees: 90, pages: [] }, "rewrite"],
  ["reorder_pdf_pages", { page_labels: "positional", page_order: [2, 1], rotations: {} }, "rewrite"],
  ["apply_page_plan", { page_labels: "positional", page_order: [2, 1], rotations: {} }, "rewrite"],
  ["apply_signature", {
    allow_resign: false,
    audit_line: "Signed by Alice",
    audit_text: "Signed by Alice",
    draw_audit_line: false,
    modification_at: "2026-11-28T08:00:00.000Z",
    placement: PLACEMENT,
    signature: { name: "alice", style: "typed", display_name: "Alice Example" },
  }, "rewrite"],
  ["prepare_signing_packet", {
    allow_resign: false,
    field_values: { Name: "Packet value" },
    require_provider_ready: false,
    signature_locations: [{
      evidence_source: "caller_supplied",
      field_type: "signature",
      height: 40,
      label: "Sign here",
      page: 1,
      participant_id: null,
      participant_role: null,
      width: 120,
      x: 50,
      y: 50,
      zone_id: "zone-1",
    }],
  }, "rewrite"],
  ["apply_text", {
    allow_resign: false,
    audit_line: "Text applied",
    font_style: "normal",
    modification_at: "2026-11-28T08:00:00.000Z",
    placement: PLACEMENT,
    record_audit_in_keywords: false,
    text: "Alice Example",
  }, "incremental"],
  ["add_signature_field", {
    allow_resign: false, field_name: null, placement: { ...PLACEMENT, label: "Sign here" },
  }, "incremental"],
  ["fill_flat_form", {
    allow_resign: false,
    items: [
      { kind: "text", ...PLACEMENT, value: "Alice Example" },
      { kind: "mark", ...PLACEMENT, y: PLACEMENT.y + 60, mark: "cross" },
    ],
    modification_at: "2026-11-28T08:00:00.000Z",
  }, "incremental"],
];

async function run(bytes, operation, options, copies = 1) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rewrite-earlier-values-")));
  roots.push(root);
  const stageDirectory = path.join(root, "stage");
  await fs.mkdir(stageDirectory, { mode: 0o700 });
  const sources = [];
  for (let index = 0; index < copies; index += 1) {
    const sourcePath = path.join(root, `source-${index}.pdf`);
    await fs.writeFile(sourcePath, bytes, { mode: 0o600 });
    const stats = await fs.lstat(sourcePath, { bigint: true });
    sources.push({
      canonical_path: sourcePath,
      file_identity: { device: String(stats.dev), inode: String(stats.ino) },
      size_bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  const response = await executePdfLibMutationRequest({
    protocol_version: 1,
    operation,
    sources,
    password: null,
    force_xfa: false,
    options,
    stage_directory: stageDirectory,
  });
  const names = (await fs.readdir(stageDirectory)).filter(name => name.endsWith(".pdf")).sort();
  const outputs = await Promise.all(names.map(name => fs.readFile(path.join(stageDirectory, name))));
  return { root, response, outputs };
}

describe("a rewrite keeps no earlier value", () => {
  it("builds a source whose history really holds the sentinels", async () => {
    const bytes = await fileWithHistory();
    expect(findsValue(bytes, EARLIER_FIELD)).toBe(true);
    expect(findsValue(bytes, EARLIER_TITLE)).toBe(true);
    expect(findsValue(bytes, CURRENT_FIELD)).toBe(true);
    // The object walk sees the unreferenced earlier objects too.
    expect(await objectWalkFindsValue(bytes, EARLIER_FIELD)).toBe(true);
    expect(await objectWalkFindsValue(bytes, EARLIER_TITLE)).toBe(true);
    // pdf-lib keeps the unreferenced objects when it loads the file.
    const document = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(document.getTitle()).toBe("Current Title");
    expect(document.getForm().getTextField("Name").getText()).toBe(CURRENT_FIELD);
    // The earlier appearance is unreferenced and points at a missing object.
    expect(enforceSafeParsedPdfGraph(document).spec_null_orphan_edges).toBeGreaterThan(0);
    expect(dropUnreferencedObjects(document)).toBeGreaterThanOrEqual(2);
  });

  it.each(OPERATIONS)("%s %#", async (operation, options, expected, copies = 1) => {
    const bytes = await fileWithHistory();
    const { root, response, outputs } = await run(bytes, operation, options, copies);
    expect(outputs.length).toBeGreaterThan(0);
    const saveMode = response.result?.save_mode ?? "rewrite";
    expect(saveMode).toBe(expected);
    for (const output of outputs) {
      if (expected === "incremental") {
        // An appended update keeps the earlier revision, by design.
        expect(findsValue(output, EARLIER_FIELD)).toBe(true);
        continue;
      }
      expect(findsValue(output, EARLIER_FIELD), `${operation}: earlier field value`).toBe(false);
      expect(findsValue(output, EARLIER_TITLE), `${operation}: earlier title`).toBe(false);
      expect(await objectWalkFindsValue(output, EARLIER_FIELD), `${operation}: object walk`).toBe(false);
      expect(await objectWalkFindsValue(output, EARLIER_TITLE), `${operation}: object walk`).toBe(false);
      // qpdf writes only referenced objects, so its walk checks what a reader
      // reaches; the two searches above also see unreferenced objects.
      if (QPDF) {
        expect(await qpdfWalkFindsValue(output, EARLIER_FIELD, root)).toBe(false);
        expect(await qpdfWalkFindsValue(output, EARLIER_TITLE, root)).toBe(false);
      }
      // A fill replaces the current value too, so that one is gone as well.
      if (operation.includes("fill") || operation === "prepare_signing_packet") {
        expect(findsValue(output, CURRENT_FIELD), `${operation}: replaced field value`).toBe(false);
      }
    }
  }, 60_000);

  it("deletes every unreferenced object, including one that points at a missing object", async () => {
    const document = await PDFDocument.create();
    document.addPage([200, 200]);
    const context = document.context;
    const reached = context.register(context.obj({ Kind: PDFName.of("Reached") }));
    const holder = context.register(context.obj({ Missing: context.nextRef(), Next: reached }));
    const plain = context.register(context.obj({ Kind: PDFName.of("Plain") }));
    const kept = context.register(context.obj({ Kind: PDFName.of("Kept") }));
    document.catalog.set(PDFName.of("KeptHere"), kept);
    expect(dropUnreferencedObjects(document)).toBe(3);
    expect(context.lookup(holder)).toBeUndefined();
    expect(context.lookup(reached)).toBeUndefined();
    expect(context.lookup(plain)).toBeUndefined();
    expect(context.lookup(kept, PDFDict)).toBeDefined();
  });
});
