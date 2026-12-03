// Filling a signed form must not break the signature. fill_pdf used to
// rewrite every file with pdf-lib, which moves every byte a signature covers,
// so a filled copy of a signed form no longer verified. A signed document
// is now filled by appending an
// incremental update; what a signature forbids is refused before anything
// changes.
//
// The signed fixture is synthetic (scripts/make-signed-form-fixture.mjs).
// Signatures are verified with `openssl cms` over their byte range, the same
// check a validator makes. Without openssl on PATH those tests are reported as
// skipped (never silently passed), and CI requires it.

import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PDFDocument, PDFHexString, PDFName, PDFString } from "pdf-lib";
import { validateStructuredToolResult } from "../server/output-schemas.js";
import {
  buildIncrementalUpdate,
  keepsPrefix,
  snapshotIndirectObjects,
} from "../server/incremental-update.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SIGNED_FIXTURE = path.join(REPO_ROOT, "test/fixtures/signing/signed-form.pdf");

function hasOpenssl() {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const OPENSSL = hasOpenssl();

/** Verify the signature, or mark the test skipped when openssl is missing. */
async function expectSignatureVerifies(file, directory, skip) {
  if (!OPENSSL) {
    if (process.env.CI) throw new Error("openssl is required in CI to verify signatures");
    skip("openssl is not on PATH, so the signature was not verified");
    return;
  }
  expect(await signatureVerifies(file, directory)).toBe(true);
}

async function signatureVerifies(file, directory) {
  const bytes = await fs.readFile(file);
  const latin = bytes.toString("latin1");
  const range = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(latin).slice(1).map(Number);
  const der = Buffer.from(latin.slice(range[1] + 1, range[2] - 1), "hex");
  const length = der[1] & 0x80 ? 2 + (der[1] & 0x7f) + der.readUIntBE(2, der[1] & 0x7f) : 2 + der[1];
  const derPath = path.join(directory, "verify.der");
  const contentPath = path.join(directory, "verify.bin");
  await fs.writeFile(derPath, der.subarray(0, length));
  await fs.writeFile(contentPath, Buffer.concat([
    bytes.subarray(range[0], range[0] + range[1]),
    bytes.subarray(range[2], range[2] + range[3]),
  ]));
  try {
    execFileSync("openssl", ["cms", "-verify", "-binary", "-inform", "DER", "-in", derPath,
      "-content", contentPath, "-noverify", "-out", process.platform === "win32" ? "NUL" : "/dev/null"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Append a change to the signed fixture, the way a later signer or tool would. */
async function signedFixtureWith(change) {
  const original = new Uint8Array(await fs.readFile(SIGNED_FIXTURE));
  const doc = await PDFDocument.load(original, { updateMetadata: false });
  const snapshot = snapshotIndirectObjects(doc, original);
  change(doc);
  return buildIncrementalUpdate(doc, original, snapshot).bytes;
}

function signatureField(doc) {
  const fields = doc.context.lookup(doc.catalog.lookup(PDFName.of("AcroForm")).get(PDFName.of("Fields")));
  return fields.asArray().map(ref => doc.context.lookup(ref))
    .find(field => field.get(PDFName.of("FT")) === PDFName.of("Sig"));
}

/**
 * Whether a value appears anywhere in a PDF: in the raw bytes or in any
 * stream inflated, as Latin-1 text or as a hex string in Latin-1 or UTF-16BE.
 * pdf-lib writes a field's value as a UTF-16BE hex string and keeps most
 * objects in compressed object streams, so a plain byte search would miss it.
 */
function findsValue(bytes, value) {
  const latin = Buffer.from(value, "latin1");
  const utf16 = Buffer.from(value, "utf16le").swap16();
  const needles = [value, latin.toString("hex"), utf16.toString("hex")]
    .flatMap(needle => [needle, needle.toUpperCase()]);
  const haystacks = [bytes.toString("latin1")];
  const text = bytes.toString("latin1");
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

async function textValue(file, name) {
  const doc = await PDFDocument.load(await fs.readFile(file), { updateMetadata: false });
  return doc.getForm().getTextField(name).getText() ?? null;
}

// A fill runs in an isolated pdf-lib worker and can take 6-8 s on an Intel Mac
// (bead i1a3), past Vitest's 5 s default. A test cut off mid-fill leaves its
// operation holding the output folder's commit lock, so later tests in this
// file then fail for a reason unrelated to theirs. Give every test the limit
// its siblings in other stdio suites use.
const FILL_TEST_TIMEOUT_MS = 120_000;

describe("filling signed and unsigned forms (stdio)", { timeout: FILL_TEST_TIMEOUT_MS }, () => {
  let client;
  let transport;
  let directory;

  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      text: result.content.map(block => block.text ?? "").join("\n"),
      structured: result.structuredContent,
      result,
    };
  }

  async function succeed(name, args) {
    const outcome = await call(name, args);
    expect(outcome.isError, outcome.text).toBe(false);
    expect(validateStructuredToolResult(name, outcome.result).isError).toBeFalsy();
    return outcome;
  }

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "signed-fill");
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state") },
      stderr: "pipe",
    });
    client = new Client({ name: "signed-fill-test", version: "1.0.0" });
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

  it("fills a signed form by appending, and the signature still verifies", async ({ skip }) => {
    const source = path.join(directory, "signed.pdf");
    const output = path.join(directory, "signed-filled.pdf");
    await fs.copyFile(SIGNED_FIXTURE, source);
    const { text, structured } = await succeed("fill_pdf", {
      pdf_path: source, output_path: output, field_data: { full_name: "Jane Q. Example" },
    });
    expect(structured).toMatchObject({ save_mode: "incremental", signatures_kept: 1, filled_fields: ["full_name"] });
    expect(text).toContain("appended as an incremental update");
    const original = new Uint8Array(await fs.readFile(SIGNED_FIXTURE));
    expect(keepsPrefix(new Uint8Array(await fs.readFile(output)), original)).toBe(true);
    expect(await textValue(output, "full_name")).toBe("Jane Q. Example");
    expect(await textValue(output, "company")).toBe("Example Widgets LLC");
    await expectSignatureVerifies(output, directory, skip);
  });

  it("says when a signed fill replaces a value, because the earlier revision keeps it", async () => {
    const source = path.join(directory, "signed-replace.pdf");
    const output = path.join(directory, "signed-replace-out.pdf");
    await fs.copyFile(SIGNED_FIXTURE, source);
    const { text, structured } = await succeed("fill_pdf", {
      pdf_path: source, output_path: output, field_data: { full_name: "Jane Q. Example", company: "Renamed LLC" },
    });
    expect(structured.save_mode).toBe("incremental");
    expect(text).toMatch(/The earlier value of 'company' remains in the file's earlier revision/);
    expect(text).not.toMatch(/'full_name' remains/);
    expect(await textValue(output, "company")).toBe("Renamed LLC");
  });

  it("fills a signed form in place, keeping a backup", async ({ skip }) => {
    const file = path.join(directory, "in-place.pdf");
    await fs.copyFile(SIGNED_FIXTURE, file);
    const { structured, text } = await succeed("fill_pdf", {
      pdf_path: file, output_path: file, field_data: { full_name: "In Place" },
    });
    expect(structured.save_mode).toBe("incremental");
    expect(text).toContain("Original backed up to:");
    await expectSignatureVerifies(file, directory, skip);
  });

  it("refuses to write a signature field, and says filling cannot sign", async () => {
    const source = path.join(directory, "sig-field.pdf");
    await fs.copyFile(SIGNED_FIXTURE, source);
    const outcome = await call("fill_pdf", {
      pdf_path: source, output_path: path.join(directory, "never.pdf"), field_data: { approver_signature: "x" },
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toMatch(/is a signature field\. Filling cannot sign/);
    await expect(fs.access(path.join(directory, "never.pdf"))).rejects.toThrow();
  });

  it("refuses a field the signature locks, and a DocMDP level 1 certification", async () => {
    const locked = path.join(directory, "locked.pdf");
    await fs.writeFile(locked, await signedFixtureWith(doc => {
      signatureField(doc).set(PDFName.of("Lock"), doc.context.obj({
        Type: "SigFieldLock", Action: "Include", Fields: [PDFString.of("full_name")],
      }));
    }));
    const lockedOutcome = await call("fill_pdf", {
      pdf_path: locked, output_path: path.join(directory, "locked-out.pdf"), field_data: { full_name: "Nope" },
    });
    expect(lockedOutcome.isError).toBe(true);
    expect(lockedOutcome.text).toMatch(/'full_name' is locked by an existing signature/);
    // A field the lock does not name can still be filled.
    const { structured } = await succeed("fill_pdf", {
      pdf_path: locked, output_path: path.join(directory, "locked-company.pdf"), field_data: { company: "Other LLC" },
    });
    expect(structured.save_mode).toBe("incremental");

    const certified = path.join(directory, "certified.pdf");
    await fs.writeFile(certified, await signedFixtureWith(doc => {
      const signature = signatureField(doc).get(PDFName.of("V"));
      doc.context.lookup(signature).set(PDFName.of("Reference"), doc.context.obj([doc.context.obj({
        Type: "SigRef", TransformMethod: "DocMDP", TransformParams: doc.context.obj({ Type: "TransformParams", P: 1, V: "1.2" }),
      })]));
      doc.catalog.set(PDFName.of("Perms"), doc.context.obj({ DocMDP: signature }));
    }));
    const certifiedOutcome = await call("fill_pdf", {
      pdf_path: certified, output_path: path.join(directory, "certified-out.pdf"), field_data: { full_name: "Nope" },
    });
    expect(certifiedOutcome.isError).toBe(true);
    expect(certifiedOutcome.text).toMatch(/DocMDP level 1/);
  });

  it("fills only the requested field: another field without an appearance is left alone", async ({ skip }) => {
    // Exclude-lock everything but full_name, and strip company's appearance,
    // which pdf-lib's form-wide update would otherwise regenerate.
    const file = path.join(directory, "exclude-lock.pdf");
    await fs.writeFile(file, await signedFixtureWith(doc => {
      signatureField(doc).set(PDFName.of("Lock"), doc.context.obj({
        Type: "SigFieldLock", Action: "Exclude", Fields: [PDFString.of("full_name")],
      }));
      const company = doc.getForm().getTextField("company");
      for (const widget of company.acroField.getWidgets()) widget.dict.delete(PDFName.of("AP"));
    }));
    const output = path.join(directory, "exclude-lock-out.pdf");
    const { structured } = await succeed("fill_pdf", {
      pdf_path: file, output_path: output, field_data: { full_name: "Allowed" },
    });
    expect(structured.save_mode).toBe("incremental");
    const before = await PDFDocument.load(await fs.readFile(file), { updateMetadata: false });
    const after = await PDFDocument.load(await fs.readFile(output), { updateMetadata: false });
    const companyBefore = before.getForm().getTextField("company").acroField.getWidgets()[0].dict;
    const companyAfter = after.getForm().getTextField("company").acroField.getWidgets()[0].dict;
    expect(companyAfter.has(PDFName.of("AP"))).toBe(companyBefore.has(PDFName.of("AP")));
    await expectSignatureVerifies(output, directory, skip);
  });

  it("enforces a FieldMDP lock declared only in the signature's references", async () => {
    const file = path.join(directory, "reference-lock.pdf");
    await fs.writeFile(file, await signedFixtureWith(doc => {
      const signature = doc.context.lookup(signatureField(doc).get(PDFName.of("V")));
      signature.set(PDFName.of("Reference"), doc.context.obj([doc.context.obj({
        Type: "SigRef", TransformMethod: "FieldMDP",
        TransformParams: doc.context.obj({ Type: "TransformParams", Action: "Include", Fields: [PDFString.of("company")] }),
      })]));
    }));
    const outcome = await call("fill_pdf", {
      pdf_path: file, output_path: path.join(directory, "reference-lock-out.pdf"), field_data: { company: "Changed" },
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toMatch(/'company' is locked by an existing signature/);
  });

  it("refuses a signed XFA form rather than dropping or contradicting its XFA layer", async () => {
    const file = path.join(directory, "signed-xfa.pdf");
    await fs.writeFile(file, await signedFixtureWith(doc => {
      const xfa = doc.context.register(doc.context.stream("<xdp:xdp xmlns:xdp=\"http://ns.adobe.com/xdp/\"/>"));
      doc.catalog.lookup(PDFName.of("AcroForm")).set(PDFName.of("XFA"), xfa);
    }));
    const outcome = await call("fill_pdf", {
      pdf_path: file, output_path: path.join(directory, "signed-xfa-out.pdf"), field_data: { full_name: "Nope" },
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toMatch(/carries an XFA form/);
  });

  it("fills each row of a signed template by appending", async ({ skip }) => {
    const template = path.join(directory, "template.pdf");
    const csv = path.join(directory, "rows.csv");
    await fs.copyFile(SIGNED_FIXTURE, template);
    await fs.writeFile(csv, "filename,full_name\nrow-one,\"Example, Jane\"\nrow-two,Sam Example\n");
    const outputDirectory = path.join(directory, "bulk");
    const { text, structured } = await succeed("bulk_fill_from_csv", {
      pdf_path: template, csv_path: csv, output_directory: outputDirectory, filename_column: "filename",
    });
    expect(text).toContain("each fill was appended as an incremental update");
    for (const row of structured.results) {
      expect(row.fields_filled).toBe(1);
      await expectSignatureVerifies(row.output_path, directory, skip);
    }
    expect(await textValue(structured.results[0].output_path, "full_name")).toBe("Example, Jane");
  });

  it("appends a fresh fill of an unsigned form, and no longer reports a non-fillable field as filled", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const form = doc.getForm();
    form.createTextField("name").addToPage(page, { x: 20, y: 300, width: 200, height: 20 });
    form.createButton("submit").addToPage("Submit", page, { x: 20, y: 250, width: 80, height: 20 });
    const source = path.join(directory, "unsigned.pdf");
    const output = path.join(directory, "unsigned-out.pdf");
    await fs.writeFile(source, await doc.save());
    const { structured, text } = await succeed("fill_pdf", {
      pdf_path: source, output_path: output, field_data: { name: "A", submit: "x" },
    });
    expect(structured).toMatchObject({ save_mode: "incremental", signatures_kept: 0, filled_fields: ["name"] });
    expect(structured.fill_errors.join(" ")).toMatch(/'submit': is not a fillable field/);
    expect(text).toMatch(/appended as an incremental update: the original file's bytes are unchanged/);
    // The original bytes are an exact prefix of the output, and the output is longer.
    const original = new Uint8Array(await fs.readFile(source));
    const filled = new Uint8Array(await fs.readFile(output));
    expect(filled.length).toBeGreaterThan(original.length);
    expect(Buffer.from(filled.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true);
    expect(await textValue(output, "name")).toBe("A");
  });

  it("rewrites a correction as one revision, so the replaced value is nowhere in the output", async () => {
    const OLD = "OLD-VALUE-SENTINEL-7";
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const form = doc.getForm();
    form.createTextField("name").addToPage(page, { x: 20, y: 300, width: 200, height: 20 });
    form.createTextField("company").addToPage(page, { x: 20, y: 250, width: 200, height: 20 });
    const source = path.join(directory, "correction-source.pdf");
    const first = path.join(directory, "correction-first.pdf");
    const corrected = path.join(directory, "correction-final.pdf");
    await fs.writeFile(source, await doc.save());
    // A fresh fill appends, so the file now has an appended revision holding OLD.
    const firstFill = await succeed("fill_pdf", { pdf_path: source, output_path: first, field_data: { name: OLD } });
    expect(firstFill.structured.save_mode).toBe("incremental");
    // The search below does find OLD while a revision holds it.
    expect(findsValue(await fs.readFile(first), OLD)).toBe(true);
    // Correcting it replaces an existing value: rewritten, and the reply says why.
    const { structured, text } = await succeed("fill_pdf", {
      pdf_path: first, output_path: corrected, field_data: { name: "Corrected Name", company: "Example Widgets LLC" },
    });
    expect(structured).toMatchObject({
      save_mode: "rewrite", save_reason: "replaces_existing_values", filled_fields: ["name", "company"],
    });
    expect(text).toMatch(/replaced or cleared existing field values, so the file was rewritten as a single revision/);
    const bytes = await fs.readFile(corrected);
    expect(findsValue(bytes, OLD)).toBe(false);
    expect(bytes.toString("latin1").match(/%%EOF/g)).toHaveLength(1);
    expect(await textValue(corrected, "name")).toBe("Corrected Name");
    expect(await textValue(corrected, "company")).toBe("Example Widgets LLC");
  });

  async function fillOutcome(source, label, field_data) {
    const output = path.join(directory, `${path.basename(source, ".pdf")}-${label}.pdf`);
    const { structured, text } = await succeed("fill_pdf", { pdf_path: source, output_path: output, field_data });
    return { structured, text, bytes: await fs.readFile(output) };
  }

  it("counts a value a widget shows, not only /V", async () => {
    // A checkbox whose two widgets turn on as /A and /B, with /V /B.
    const group = await PDFDocument.create();
    const groupPage = group.addPage([400, 400]);
    const box = group.getForm().createCheckBox("grp");
    box.addToPage(groupPage, { x: 20, y: 300, width: 20, height: 20 });
    box.addToPage(groupPage, { x: 60, y: 300, width: 20, height: 20 });
    box.acroField.getWidgets().forEach((widget, index) => {
      const name = index === 0 ? "A" : "B";
      const appearances = widget.dict.lookup(PDFName.of("AP"));
      for (const key of ["N", "D"]) {
        const states = appearances.lookup(PDFName.of(key));
        if (!states) continue;
        const on = states.get(PDFName.of("Yes"));
        states.delete(PDFName.of("Yes"));
        states.set(PDFName.of(name), on);
      }
      widget.dict.set(PDFName.of("AS"), PDFName.of(index === 1 ? "B" : "Off"));
    });
    box.acroField.dict.set(PDFName.of("V"), PDFName.of("B"));
    const groupPath = path.join(directory, "checkbox-group.pdf");
    await fs.writeFile(groupPath, await group.save({ useObjectStreams: false }));
    for (const [value, label] of [[true, "check"], [false, "uncheck"]]) {
      expect((await fillOutcome(groupPath, label, { grp: value })).structured.save_mode, label).toBe("rewrite");
    }

    // A checkbox shown checked (/AS /Yes) with no /V.
    const shown = await PDFDocument.create();
    const shownBox = shown.getForm().createCheckBox("agree");
    shownBox.addToPage(shown.addPage([400, 400]), { x: 20, y: 300, width: 20, height: 20 });
    shownBox.check();
    shownBox.acroField.dict.delete(PDFName.of("V"));
    const shownPath = path.join(directory, "checkbox-shown.pdf");
    await fs.writeFile(shownPath, await shown.save({ useObjectStreams: false }));
    expect((await fillOutcome(shownPath, "uncheck", { agree: false })).structured.save_mode).toBe("rewrite");

    // A text field whose appearance draws a value its /V does not hold.
    for (const mode of ["absent", "empty"]) {
      const doc = await PDFDocument.create();
      const field = doc.getForm().createTextField("t");
      field.addToPage(doc.addPage([400, 400]), { x: 20, y: 300, width: 200, height: 20 });
      field.setText("SHOWN-VALUE-SENTINEL-5");
      doc.getForm().updateFieldAppearances();
      if (mode === "absent") field.acroField.dict.delete(PDFName.of("V"));
      else field.acroField.dict.set(PDFName.of("V"), PDFString.of(""));
      const source = path.join(directory, `text-shown-${mode}.pdf`);
      await fs.writeFile(source, await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      const { structured, bytes } = await fillOutcome(source, "new", { t: "New" });
      expect(structured.save_mode, mode).toBe("rewrite");
      expect(findsValue(bytes, "SHOWN-VALUE-SENTINEL-5"), mode).toBe(false);
    }
  });

  it("counts a value drawn through nested parentheses, a form XObject, a one-stream box or /I", async () => {
    const textWithAppearance = async (label, build) => {
      const doc = await PDFDocument.create();
      const field = doc.getForm().createTextField("t");
      field.addToPage(doc.addPage([400, 400]), { x: 20, y: 300, width: 200, height: 20 });
      const context = doc.context;
      const [content, resources] = build(context);
      const appearance = context.stream(content, {
        Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 20], ...(resources ? { Resources: resources } : {}),
      });
      field.acroField.getWidgets()[0].dict.set(PDFName.of("AP"), context.obj({ N: context.register(appearance) }));
      const source = path.join(directory, `drawn-${label}.pdf`);
      await fs.writeFile(source, await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      return source;
    };
    // A literal string with balanced, unescaped parentheses.
    const nested = await textWithAppearance("nested", () => ["BT /F1 10 Tf 2 5 Td (NESTED-SENTINEL-1 (Jr)) Tj ET"]);
    const nestedOut = await fillOutcome(nested, "new", { t: "New" });
    expect(nestedOut.structured.save_mode).toBe("rewrite");
    expect(findsValue(nestedOut.bytes, "NESTED-SENTINEL-1")).toBe(false);
    // An unterminated string hides the rest of the stream, so it counts as shown.
    const unterminated = await textWithAppearance("unterminated", () => ["BT (UNTERMINATED-SENTINEL-3 Tj ET"]);
    expect((await fillOutcome(unterminated, "new", { t: "New" })).structured.save_mode).toBe("rewrite");
    // A stray close paren after a string counts as shown too.
    const stray = await textWithAppearance("stray", () => ["BT (STRAY-SENTINEL-4)) Tj ET"]);
    expect((await fillOutcome(stray, "new", { t: "New" })).structured.save_mode).toBe("rewrite");
    // Text drawn by a form XObject the appearance paints with Do.
    const xobject = await textWithAppearance("xobject", context => {
      const inner = context.register(context.stream("BT /F1 10 Tf 2 5 Td (XOBJECT-SENTINEL-2) Tj ET", {
        Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 20],
      }));
      return ["/X1 Do", context.obj({ XObject: { X1: inner } })];
    });
    const xobjectOut = await fillOutcome(xobject, "new", { t: "New" });
    expect(xobjectOut.structured.save_mode).toBe("rewrite");

    // A checkbox whose normal appearance is one stream, with no /AS or /V.
    const box = await PDFDocument.create();
    const boxField = box.getForm().createCheckBox("agree");
    boxField.addToPage(box.addPage([400, 400]), { x: 20, y: 300, width: 20, height: 20 });
    const boxWidget = boxField.acroField.getWidgets()[0];
    const tick = box.context.register(box.context.stream("0 0 m 20 20 l S", {
      Type: "XObject", Subtype: "Form", BBox: [0, 0, 20, 20],
    }));
    boxWidget.dict.set(PDFName.of("AP"), box.context.obj({ N: tick }));
    boxWidget.dict.delete(PDFName.of("AS"));
    boxField.acroField.dict.delete(PDFName.of("V"));
    const boxPath = path.join(directory, "checkbox-one-stream.pdf");
    await fs.writeFile(boxPath, await box.save({ useObjectStreams: false, updateFieldAppearances: false }));
    expect((await fillOutcome(boxPath, "uncheck", { agree: false })).structured.save_mode).toBe("rewrite");

    // A list box selected only through /I.
    const list = await PDFDocument.create();
    const listField = list.getForm().createOptionList("l");
    listField.addOptions(["p", "q"]);
    listField.addToPage(list.addPage([400, 400]), { x: 20, y: 200, width: 80, height: 60 });
    listField.acroField.dict.delete(PDFName.of("V"));
    listField.acroField.dict.set(PDFName.of("I"), list.context.obj([0]));
    const listPath = path.join(directory, "list-indices.pdf");
    await fs.writeFile(listPath, await list.save({ useObjectStreams: false }));
    expect((await fillOutcome(listPath, "q", { l: "q" })).structured.save_mode).toBe("rewrite");

    // A radio group whose /V and a widget's /AS disagree.
    const radioDoc = await PDFDocument.create();
    const radioPage = radioDoc.addPage([400, 400]);
    const radio = radioDoc.getForm().createRadioGroup("r");
    radio.addOptionToPage("a", radioPage, { x: 20, y: 350, width: 15, height: 15 });
    radio.addOptionToPage("b", radioPage, { x: 50, y: 350, width: 15, height: 15 });
    radio.select("a");
    const [first, second] = radio.acroField.getWidgets();
    first.dict.set(PDFName.of("AS"), PDFName.of("Off"));
    second.dict.set(PDFName.of("AS"), second.getOnValue());
    const radioPath = path.join(directory, "radio-disagree.pdf");
    await fs.writeFile(radioPath, await radioDoc.save({ useObjectStreams: false, updateFieldAppearances: false }));
    expect((await fillOutcome(radioPath, "a", { r: "a" })).structured.save_mode).toBe("rewrite");
  });

  it("rewrites when an appearance is too large or cannot be read", async () => {
    for (const kind of ["oversized", "unreadable"]) {
      const doc = await PDFDocument.create();
      const field = doc.getForm().createTextField("t");
      field.addToPage(doc.addPage([400, 400]), { x: 20, y: 300, width: 200, height: 20 });
      const context = doc.context;
      // Spaces only, so a full decode would find no text; it is the size that matters.
      const stream = kind === "oversized"
        ? context.flateStream(Buffer.alloc(5 * 1024 * 1024, 0x20), { Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 20] })
        : context.stream("not flate data", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 20], Filter: "FlateDecode" });
      field.acroField.getWidgets()[0].dict.set(PDFName.of("AP"), context.obj({ N: context.register(stream) }));
      const source = path.join(directory, `appearance-${kind}.pdf`);
      await fs.writeFile(source, await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      const { structured } = await fillOutcome(source, "new", { t: "New" });
      expect(structured, kind).toMatchObject({ save_mode: "rewrite", save_reason: "replaces_existing_values" });
    }
  });

  it("counts an inherited value, and says only that the earlier revision is gone", async () => {
    const doc = await PDFDocument.create();
    const field = doc.getForm().createTextField("p.k");
    field.addToPage(doc.addPage([400, 400]), { x: 20, y: 300, width: 200, height: 20 });
    const parent = doc.context.lookup(field.acroField.dict.get(PDFName.of("Parent")));
    parent.set(PDFName.of("V"), PDFHexString.fromText("Inherited"));
    parent.set(PDFName.of("FT"), PDFName.of("Tx"));
    const source = path.join(directory, "inherited.pdf");
    await fs.writeFile(source, await doc.save({ useObjectStreams: false }));
    const { structured, text } = await fillOutcome(source, "new", { "p.k": "New" });
    expect(structured).toMatchObject({ save_mode: "rewrite", save_reason: "replaces_existing_values" });
    expect(text).toMatch(/rewritten as a single revision: the earlier revision is not kept/);
  });

  it("appends a fresh radio, dropdown or list choice, and rewrites a changed one", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const form = doc.getForm();
    const radio = form.createRadioGroup("r");
    radio.addOptionToPage("a", page, { x: 20, y: 350, width: 15, height: 15 });
    radio.addOptionToPage("b", page, { x: 50, y: 350, width: 15, height: 15 });
    radio.select("a");
    const freshRadio = form.createRadioGroup("r2");
    freshRadio.addOptionToPage("a", page, { x: 20, y: 320, width: 15, height: 15 });
    freshRadio.addOptionToPage("b", page, { x: 50, y: 320, width: 15, height: 15 });
    const dropdown = form.createDropdown("d");
    dropdown.addOptions(["x", "y"]);
    dropdown.addToPage(page, { x: 20, y: 280, width: 80, height: 20 });
    dropdown.select("x");
    const freshDropdown = form.createDropdown("d2");
    freshDropdown.addOptions(["x", "y"]);
    freshDropdown.addToPage(page, { x: 120, y: 280, width: 80, height: 20 });
    const list = form.createOptionList("l");
    list.addOptions(["p", "q", "s"]);
    list.enableMultiselect();
    list.addToPage(page, { x: 20, y: 200, width: 80, height: 60 });
    list.select(["p", "q"]);
    const freshList = form.createOptionList("l2");
    freshList.addOptions(["p", "q", "s"]);
    freshList.enableMultiselect();
    freshList.addToPage(page, { x: 120, y: 200, width: 80, height: 60 });
    const source = path.join(directory, "choices.pdf");
    await fs.writeFile(source, await doc.save());
    const cases = [
      [{ r: "b" }, "radio-replace", "rewrite"],
      [{ r: "a" }, "radio-same", "incremental"],
      [{ r2: "b" }, "radio-fresh", "incremental"],
      [{ d: "y" }, "dropdown-replace", "rewrite"],
      [{ d: "x" }, "dropdown-same", "incremental"],
      [{ d2: "y" }, "dropdown-fresh", "incremental"],
      [{ l: "p" }, "list-narrow", "rewrite"],
      [{ l2: "q" }, "list-fresh", "incremental"],
    ];
    for (const [field_data, label, expected] of cases) {
      expect((await fillOutcome(source, label, field_data)).structured.save_mode, label).toBe(expected);
    }
  });

  it("says a fresh append keeps the revisions the file already had", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const form = doc.getForm();
    form.createTextField("first").addToPage(page, { x: 20, y: 300, width: 200, height: 20 });
    form.createTextField("second").addToPage(page, { x: 20, y: 250, width: 200, height: 20 });
    const source = path.join(directory, "revisions.pdf");
    await fs.writeFile(source, await doc.save());
    const once = await fillOutcome(source, "once", { first: "One" });
    expect(once.structured).toMatchObject({ save_mode: "incremental", save_reason: null });
    expect(once.text).not.toMatch(/Earlier revisions already in the file are kept/);
    const appended = path.join(directory, "revisions-once.pdf");
    const twice = await fillOutcome(appended, "twice", { second: "Two" });
    expect(twice.structured.save_mode).toBe("incremental");
    expect(twice.text).toMatch(/Earlier revisions already in the file are kept/);
  });

  it("treats clearing a value, or unchecking a box, as replacing it", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const form = doc.getForm();
    const name = form.createTextField("name");
    name.addToPage(page, { x: 20, y: 300, width: 200, height: 20 });
    name.setText("Prefilled");
    const agree = form.createCheckBox("agree");
    agree.addToPage(page, { x: 20, y: 250, width: 20, height: 20 });
    agree.check();
    const source = path.join(directory, "clearing.pdf");
    await fs.writeFile(source, await doc.save());
    for (const [field_data, label] of [[{ name: "" }, "cleared"], [{ agree: false }, "unchecked"]]) {
      const { structured } = await succeed("fill_pdf", {
        pdf_path: source, output_path: path.join(directory, `clearing-${label}.pdf`), field_data,
      });
      expect(structured.save_mode, label).toBe("rewrite");
    }
    // Setting a field to the value it already holds replaces nothing.
    const { structured } = await succeed("fill_pdf", {
      pdf_path: source, output_path: path.join(directory, "clearing-same.pdf"), field_data: { name: "Prefilled", agree: true },
    });
    expect(structured.save_mode).toBe("incremental");
  });

  it("an empty signature field is not a signature: stamping text is not refused", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const context = doc.context;
    const field = context.register(context.obj({
      Type: "Annot", Subtype: "Widget", FT: "Sig", T: PDFString.of("sign_here"),
      Rect: [20, 20, 200, 60], F: 4, P: page.ref,
    }));
    page.node.addAnnot(field);
    doc.catalog.getOrCreateAcroForm().addField(field);
    const source = path.join(directory, "empty-sig-field.pdf");
    await fs.writeFile(source, await doc.save());
    const { text } = await succeed("apply_text", {
      pdf_path: source, output_path: path.join(directory, "stamped.pdf"),
      page: 1, x: 20, y: 20, width: 200, height: 20, text: "2026-11-25",
    });
    expect(text).not.toMatch(/cryptographic signature/);
  });
});
