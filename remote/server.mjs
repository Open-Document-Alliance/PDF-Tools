/**
 * PDF Tools remote MCP server, stateless profile.
 * See docs/REMOTE_STATELESS_PROFILE_2026-09-19.md for the properties this
 * implementation has to keep: nothing stored, nobody authenticated, bytes in
 * and bytes out, no document-derived values in logs, hard caps, narrow surface.
 *
 * The PDF work reuses server/helpers.js, the same byte-level primitives the
 * local product uses, so the two surfaces cannot drift apart on behavior that
 * matters (zone detection, signing intent, XFA refusal).
 */

import { Server } from "@modelcontextprotocol/server";
import { PDFDocument } from "pdf-lib";
import { createHash } from "node:crypto";

import {
  assertParsedXfaMutationAllowed,
  assertXfaMutationAllowed,
  detectExistingSignatures,
  detectSignatureZones,
  formatSigningAuditLine,
  stampSignatureOnPage,
  validateSigningIntent,
} from "../server/helpers.js";
import { fetchPdfBytes, FetchRefused, MAX_PDF_BYTES } from "./fetch-guard.mjs";
import { DecodeBudgetExceeded, decodeLimitReached, isAllocationFailure, MEMORY_LIMIT_CODE, MEMORY_LIMIT_MESSAGE, withCallBudget } from "./decode-budget.mjs";
import { loadBoundedPdfjs } from "./pdfjs-bounded.mjs";
import { createDocumentTools } from "./document-tools.mjs";
import { saveLiveDocument } from "./live-save.mjs";
import { hostedSkills, skillParams, SKILLS_EXTENSION } from "./skills.mjs";
import { declaredFiles, FILES_EXTENSION, UPLOAD_PROPERTY } from "./files.mjs";
import { createLuminTools } from "./lumin-tools.mjs";
import { causeFields, describeError, takeCause, withCause } from "./error-cause.mjs";
import { OUTPUT_RESOURCE_URI, OUTPUT_TOOL_NAMES, outputResource } from "./output-card.mjs";

export const SERVER_NAME = "pdf-tools-remote";
export const SERVER_VERSION = "0.2.0";
export const MAX_PAGES = 200;

/**
 * The ceiling on a document sent inline, which is lower than the one on a
 * document we fetch ourselves and is not ours to choose.
 *
 * The host rejects a request body over about 4.5 MB before this code runs, and
 * base64 inflates a document by a third, so roughly 3 MB of PDF is as much as
 * can arrive inline. Measured against the deployed endpoint: a 4.0 MB request
 * succeeded, 8.0 MB and 16 MB were refused by the host in about 160 ms with a
 * message this service never sees.
 *
 * Refusing it here first is the difference between a caller being told to pass
 * a URL instead and a caller reading "Request Entity Too Large" from a server
 * it has never heard of.
 */
export const MAX_INLINE_PDF_BYTES = 3 * 1024 * 1024;

const PDF_INPUT_PROPERTIES = {
  file: {
    type: "object",
    description: "A PDF attachment the host supplies itself, with its file_id and temporary download URL, fetched for this request only. Never build one from a file name or path; if the host did not supply it, use pdf_url.",
    properties: {
      download_url: { type: "string" },
      file_id: { type: "string" },
      mime_type: { type: "string" },
      file_name: { type: "string" },
    },
    required: ["download_url", "file_id"],
    additionalProperties: false,
  },
  pdf_url: {
    type: "string",
    description: "HTTPS URL of the PDF, which this service fetches itself. Prefer this: it accepts documents up to 25 MB, where an inline document is limited to 3 MB. Use it only for a document already at a public link; never ask the person to publish a private document to get one.",
  },
  pdf_base64: {
    type: "string",
    description: "The PDF itself, base64 encoded, for a document with no public URL. Limited to 3 MB; above that the request is rejected before it arrives, so pass pdf_url instead.",
  },
};

/**
 * What a refusal for a missing or unusable PDF tells the model to do next. A
 * file uploaded to a chat does not reach this service unless the host attaches
 * it, so retrying with the same arguments only repeats the refusal.
 */
export const NO_PDF_GUIDANCE = "Do not retry the call unchanged. Pass the document as file only when the host supplied that attachment itself. Pass pdf_url only for a document already at a public HTTPS link; never ask the person to publish a private document. Otherwise point them to the local PDF Tools plugin, which reads files on their own machine: https://github.com/Open-Document-Alliance/PDF-Tools";

class ToolRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Resolve either input form to bytes. Nothing here touches a filesystem. */
async function resolveBytes({ file, pdf_url, pdf_base64, _uploaded_bytes }, fetchOptions = {}) {
  if ([file, pdf_url, pdf_base64, _uploaded_bytes].filter(value => value !== undefined).length > 1) {
    throw new ToolRefusal("AMBIGUOUS_INPUT", "Supply exactly one of file, pdf_url or pdf_base64, never more than one.");
  }
  // Bytes confirmed in transfer storage by the Files extension (remote/files.mjs).
  // Network JSON cannot produce a Uint8Array, so a caller cannot supply this.
  if (_uploaded_bytes !== undefined) {
    if (!(_uploaded_bytes instanceof Uint8Array) || _uploaded_bytes.length === 0 || _uploaded_bytes.length > MAX_PDF_BYTES) {
      throw new ToolRefusal("INVALID_UPLOAD", "The uploaded document could not be used.");
    }
    return _uploaded_bytes;
  }
  if (file !== undefined) {
    if (!file || typeof file !== "object" || Array.isArray(file)
      || Object.keys(file).some(key => !["download_url", "file_id", "mime_type", "file_name"].includes(key))
      || typeof file.file_id !== "string" || !file.file_id || file.file_id.length > 512
      || typeof file.download_url !== "string" || file.download_url.length > 8192
      || (file.mime_type !== undefined && file.mime_type !== "application/pdf")
      || (file.file_name !== undefined && (typeof file.file_name !== "string" || !file.file_name.toLowerCase().endsWith(".pdf")))) {
      throw new ToolRefusal("INVALID_FILE", `That attachment cannot be used: file needs the file_id and HTTPS download_url the host supplied for a PDF, not a file name or path. ${NO_PDF_GUIDANCE}`);
    }
    let url;
    try { url = new URL(file.download_url); } catch { /* rejected below */ }
    if (url?.protocol !== "https:" || url.username || url.password) {
      throw new ToolRefusal("INVALID_FILE", `The attachment must use an HTTPS download URL without embedded credentials. ${NO_PDF_GUIDANCE}`);
    }
    return fetchPdfBytes(file.download_url, fetchOptions);
  }
  if (pdf_url) return fetchPdfBytes(pdf_url, fetchOptions);
  if (pdf_base64) {
    if (typeof pdf_base64 !== "string" || pdf_base64.length > 4 * Math.ceil(MAX_INLINE_PDF_BYTES / 3)) {
      throw new ToolRefusal("TOO_LARGE_INLINE", "Inline PDF data exceeds the 3 MB limit. Use file or pdf_url for inputs up to 25 MB, or local PDF Tools: https://github.com/Open-Document-Alliance/PDF-Tools.");
    }
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(pdf_base64)) {
      throw new ToolRefusal("INVALID_BASE64", "PDF data must be canonical base64.");
    }
    const bytes = new Uint8Array(Buffer.from(pdf_base64, "base64"));
    if (Buffer.from(bytes).toString("base64") !== pdf_base64) {
      throw new ToolRefusal("INVALID_BASE64", "PDF data must be canonical base64.");
    }
    if (bytes.length === 0) throw new ToolRefusal("EMPTY_INPUT", "That base64 value did not decode to any bytes.");
    if (bytes.length > MAX_INLINE_PDF_BYTES) {
      throw new ToolRefusal(
        "TOO_LARGE_INLINE",
        `That document is ${(bytes.length / 1024 / 1024).toFixed(1)} MB, above the `
          + `${MAX_INLINE_PDF_BYTES / 1024 / 1024} MB limit for a document sent inline. `
          + `Pass pdf_url instead and this service will fetch it, which allows up to `
          + `${MAX_PDF_BYTES / 1024 / 1024} MB. For a document that has no public URL and is larger `
          + `than this, run PDF Tools on the machine that holds it: `
          + `https://github.com/Open-Document-Alliance/PDF-Tools`,
      );
    }
    return bytes;
  }
  throw new ToolRefusal("MISSING_INPUT", `No PDF arrived with this call: supply file, pdf_url or pdf_base64. ${NO_PDF_GUIDANCE}`);
}

/**
 * Load with pdf-lib. Encrypted documents are refused in this profile: handling
 * a password would mean accepting a secret, and this service promises to keep
 * nothing.
 */
async function loadDocument(bytes) {
  let document;
  try {
    document = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
  } catch (error) {
    if (/encrypt/i.test(String(error?.message))) {
      throw new ToolRefusal(
        "ENCRYPTED",
        "That PDF is encrypted. This service never takes passwords; the local PDF Tools server (Claude plugin or desktop app) handles encrypted files on your own machine.",
      );
    }
    throw new ToolRefusal("UNREADABLE", "That file could not be read as a PDF.");
  }
  // pdf-lib parses lazily, so a broken page tree (a /Pages that is not a
  // dictionary, missing /Kids, a cycle) first fails here, after the load.
  let pages;
  try {
    pages = document.getPageCount();
  } catch {
    throw new ToolRefusal("UNREADABLE", "That file could not be read as a PDF: its page tree is damaged.");
  }
  if (pages > MAX_PAGES) {
    throw new ToolRefusal("TOO_MANY_PAGES", `That document has ${pages} pages, above the ${MAX_PAGES} page limit.`);
  }
  return document;
}

function refuseSignatureFields(document) {
  if (detectExistingSignatures(document).present) {
    throw new ToolRefusal("ALREADY_SIGNED", "That PDF has a detected signature field. Saving could invalidate a signature; use a local review workflow.");
  }
}

function ok(text, structured) {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

function refusal(code, message) {
  return { isError: true, content: [{ type: "text", text: `${code}: ${message}` }] };
}

function fieldSummary(field) {
  const type = field.constructor.name.replace(/^PDF/, "").replace(/Field$/, "").toLowerCase();
  let value = null;
  try {
    if (typeof field.getText === "function") value = field.getText() ?? "";
    else if (typeof field.isChecked === "function") value = field.isChecked();
    else if (typeof field.getSelected === "function") value = field.getSelected();
  } catch {
    value = null;
  }
  return { name: field.getName(), type, value };
}

const TOOLS = [
  {
    name: "read_form_fields",
    description:
      "List a PDF's form fields with names, types and current values. Government forms name fields in codes such as f1_01, so call render or look at the document before deciding which field is which.",
    inputSchema: { type: "object", properties: { ...PDF_INPUT_PROPERTIES } },
    annotations: { title: "Read Form Fields", readOnlyHint: true },
    async handler(args) {
      const bytes = await resolveBytes(args);
      const document = await loadDocument(bytes);
      const fields = document.getForm().getFields().map(fieldSummary);
      const summary = fields.length === 0
        ? "That PDF has no fillable form fields. It can still be signed with apply_signature."
        : `${fields.length} form fields:\n${fields
            .map((f) => `  ${f.name} [${f.type}]${f.value ? ` = ${f.value}` : ""}`)
            .join("\n")}`;
      return ok(summary, { page_count: document.getPageCount(), fields });
    },
  },
  {
    name: "fill_form",
    description:
      "Fill named form fields and return the filled PDF as base64. Field names must match read_form_fields exactly. Nothing is stored on the server.",
    inputSchema: {
      type: "object",
      properties: {
        ...PDF_INPUT_PROPERTIES,
        fields: {
          type: "object",
          description: "Field name to value. Text fields take strings, checkboxes take true or false.",
          additionalProperties: { type: ["string", "boolean"] },
        },
      },
      required: ["fields"],
    },
    annotations: { title: "Fill Form" },
    async handler({ fields, ...input }) {
      const bytes = await resolveBytes(input);
      const document = await loadDocument(bytes);
      const xfaNotice = assertParsedXfaMutationAllowed(document);
      refuseSignatureFields(document);
      const form = document.getForm();
      const filled = [];
      const notFilled = [];
      for (const [name, value] of Object.entries(fields ?? {})) {
        try {
          const field = form.getField(name);
          if (typeof value === "boolean" && typeof field.check === "function") {
            if (value) field.check();
            else field.uncheck();
          } else if (typeof field.setText === "function") {
            field.setText(String(value));
          } else if (typeof field.select === "function") {
            field.select(String(value));
          } else {
            notFilled.push({ name, reason: "unsupported field type" });
            continue;
          }
          filled.push(name);
        } catch {
          notFilled.push({ name, reason: "no field with that exact name" });
        }
      }
      const output = await saveLiveDocument(document);
      const note = notFilled.length
        ? `\nNot filled: ${notFilled.map((entry) => `${entry.name} (${entry.reason})`).join(", ")}`
        : "";
      return ok(
        `Filled ${filled.length} of ${Object.keys(fields ?? {}).length} fields.${note}\n`
          + `This does not prove the form is complete or ready to submit.${xfaNotice ? `\n${xfaNotice}` : ""}`,
        {
          filled,
          not_filled: notFilled,
          xfa_notice: xfaNotice,
          pdf_base64: Buffer.from(output).toString("base64"),
        },
      );
    },
  },
  {
    name: "detect_signature_zones",
    description:
      "Find where a signature, initials, printed name or date belongs, with coordinates in points from the top-left. Call this before apply_signature rather than guessing coordinates.",
    inputSchema: { type: "object", properties: { ...PDF_INPUT_PROPERTIES } },
    annotations: { title: "Detect Signature Zones", readOnlyHint: true },
    async handler(args) {
      const bytes = await resolveBytes(args);
      const document = await loadDocument(bytes);
      const pdfjsLib = await loadBoundedPdfjs();
      const zones = await detectSignatureZones({
        pdfDoc: document,
        pdfBytes: bytes,
        pdfjsLib,
        password: null,
        onWarning: () => {},
      });
      const lines = zones.map(
        (zone, index) =>
          `${index + 1}. ${String(zone.type).toUpperCase()} p${zone.page} x=${zone.x} y=${zone.y} width=${zone.width} height=${zone.height} label="${zone.label}" confidence=${zone.confidence}`,
      );
      return ok(
        zones.length ? `Found ${zones.length} zone(s):\n${lines.join("\n")}` : "No signature zones were found.",
        { zones },
      );
    },
  },
  {
    name: "apply_signature",
    description:
      "Stamp a typed signature at a zone from detect_signature_zones and return the signed PDF. NEVER invent intent_statement or confirmed_at: both must come from the person in their own words. This is a visible stamp, not a cryptographic signature.",
    inputSchema: {
      type: "object",
      properties: {
        ...PDF_INPUT_PROPERTIES,
        display_name: { type: "string", description: "The person's name as it should appear." },
        page: { type: "integer", minimum: 1 },
        x: { type: "number", description: "Left edge in points." },
        y: { type: "number", description: "Top edge in points, top-left origin, from detect_signature_zones." },
        width: { type: "number" },
        height: { type: "number" },
        intent_statement: {
          type: "string",
          description: "REQUIRED. The person's own sentence confirming intent to sign. Ask them; never write it for them.",
        },
        confirmed_at: {
          type: "string",
          description: "REQUIRED. ISO-8601 time the person confirmed, within the last 24 hours.",
        },
        audit_line: {
          type: "boolean",
          description: "Also draw a small signer and timestamp line under the signature.",
        },
      },
      required: ["display_name", "page", "x", "y", "width", "height", "intent_statement", "confirmed_at"],
    },
    annotations: { title: "Apply Signature" },
    async handler({ display_name, page, x, y, width, height, intent_statement, confirmed_at, audit_line, ...input }) {
      // Returns the trimmed statement and a parsed Date; the audit formatter needs both.
      const intent = validateSigningIntent({
        user_intent_statement: intent_statement,
        user_confirmed_at: confirmed_at,
      });
      const bytes = await resolveBytes(input);
      const document = await loadDocument(bytes);
      const xfaNotice = assertParsedXfaMutationAllowed(document);
      refuseSignatureFields(document);
      const auditLine = formatSigningAuditLine({
        display_name,
        statement: intent.statement,
        confirmedAt: intent.confirmedAt,
        action: "signed",
      });
      await stampSignatureOnPage(
        document,
        { style: "typed", display_name },
        { page, x, y, width, height, drawAuditLine: audit_line === true, auditText: auditLine },
      );
      document.setKeywords([auditLine]);
      const output = await saveLiveDocument(document);
      return ok(
        `Stamped "${display_name}" on page ${page}.\n${auditLine}\n`
          + `This is a visible stamp, not a cryptographic signature.${xfaNotice ? `\n${xfaNotice}` : ""}`,
        { audit_line: auditLine, xfa_notice: xfaNotice, pdf_base64: Buffer.from(output).toString("base64") },
      );
    },
  },
  {
    name: "flatten_form",
    description:
      "Flatten the form so values become fixed page content that cannot be edited further. Returns the flattened PDF as base64.",
    inputSchema: { type: "object", properties: { ...PDF_INPUT_PROPERTIES } },
    annotations: { title: "Flatten Form" },
    async handler(args) {
      const bytes = await resolveBytes(args);
      const document = await loadDocument(bytes);
      const xfaNotice = assertParsedXfaMutationAllowed(document);
      refuseSignatureFields(document);
      document.getForm().flatten();
      const output = await saveLiveDocument(document);
      return ok(`Flattened. The values are now page content.${xfaNotice ? `\n${xfaNotice}` : ""}`, {
        xfa_notice: xfaNotice,
        pdf_base64: Buffer.from(output).toString("base64"),
      });
    },
  },
];

TOOLS.push(...createDocumentTools({ PDF_INPUT_PROPERTIES, resolveBytes, loadDocument, ok, ToolRefusal, MAX_PAGES, MAX_INLINE_PDF_BYTES }));

/**
 * Lumin tools exist only on the authenticated /mcp/sign surface. They are kept
 * out of TOOLS so the public endpoint can neither list nor call them.
 */
const SIGNING_TOOLS = createLuminTools({ PDF_INPUT_PROPERTIES, resolveBytes, loadDocument, ok, ToolRefusal, MAX_INLINE_PDF_BYTES });

/**
 * The approved retention statement (F1, docs/REMOTE_FILES_PROFILE_2026-11-25.md).
 * Wherever the server describes storage while the Files extension is on, it
 * says this instead of "nothing is stored", which is then no longer true.
 */
export const FILES_RETENTION = "Uploaded files and download copies are held up to 2 hours for transfer, then deleted automatically.";
const RETURNS_WITHOUT_STORING = "returns its result without storing it.";
/** Tool-description sentences that say nothing is stored, and what each says while Files is on. */
const STORAGE_SENTENCES = [
  ["Nothing is stored on the server.", FILES_RETENTION],
  ["Runs remotely without storing the PDF.", `Runs remotely. ${FILES_RETENTION}`],
];
const withFilesRetention = description => STORAGE_SENTENCES.reduce((text, [claim, replacement]) => text.replace(claim, replacement), description);

export const INSTRUCTIONS =
  "PDF Tools runs on a server. Each call takes an explicit PDF attachment, URL or inline PDF and returns its result without storing it. Read or convert bounded page ranges, search text, fill forms, and assemble or rotate pages. Extraction reports gaps and page coverage; no OCR is performed. " +
  "Signatures are visible stamps, not cryptographic signatures, and need the person's own words confirming intent. " +
  "Encrypted PDFs are refused here; the local PDF Tools server (Claude plugin or desktop app) handles those on the person's own machine. " +
  "If a call refuses because no PDF arrived, do not retry it unchanged: pass an attachment only when the host supplied it, a link only when the document is already public, and otherwise point the person to the local PDF Tools plugin. Never ask them to publish a private document.";

/**
 * Dispatch one tool call and convert refusals into typed, content-free tool
 * errors. Exported so tests exercise exactly what the transport reaches, rather
 * than reaching into the server's private handler table.
 */
const DECODE_LIMIT_CODE = "DOCUMENT_TOO_LARGE_DECODED";
const DECODE_LIMIT_MESSAGE = "This document's decompressed content exceeds what the hosted service processes. Use local PDF Tools for it: https://github.com/Open-Document-Alliance/PDF-Tools";

/** A failed allocation in a send can follow the request, so it never reads as a clean memory stop. */
const OUTCOME_SENSITIVE_TOOL_NAMES = new Set(["send_lumin_request"]);

/** Each call gets its own decode budget, including overlapping in-process calls. */
export function callTool(name, args = {}, context = {}) {
  return withCallBudget(() => callToolWithinBudget(name, args, context));
}

async function callToolWithinBudget(name, args, context) {
  const tool = TOOLS.find((candidate) => candidate.name === name)
    ?? (context?.lumin ? SIGNING_TOOLS.find((candidate) => candidate.name === name) : undefined);
  if (!tool) return refusal("UNKNOWN_TOOL", `There is no tool named ${name}.`);
  try {
    if (OUTPUT_TOOL_NAMES.has(name) && args.output_mode !== undefined && !["inline", "download"].includes(args.output_mode)) {
      return refusal("INVALID_OUTPUT_MODE", "Choose download for the result card or inline for a machine-readable base64 response.");
    }
    const result = await tool.handler(args, context);
    if (decodeLimitReached()) return refusal(DECODE_LIMIT_CODE, DECODE_LIMIT_MESSAGE);
    const output = result.structuredContent?.pdf_base64;
    if (output && Buffer.byteLength(output, "base64") > MAX_INLINE_PDF_BYTES) {
      return refusal("OUTPUT_TOO_LARGE", "The output exceeds the 3 MB inline transfer limit. Request fewer pages or use the local PDF Tools edition.");
    }
    if (output) {
      const bytes = Buffer.from(output, "base64");
      result.structuredContent.output = {
        ...result.structuredContent.output,
        sha256: createHash("sha256").update(bytes).digest("hex"), size_bytes: bytes.length,
      };
      if (args.output_mode === "download") {
        result._meta = { ...result._meta, pdf_file: { pdf_base64: output, output: result.structuredContent.output } };
        delete result.structuredContent.pdf_base64;
        result.structuredContent.output_handoff = "result_card_download_requires_host_support";
      }
    }
    return result;
  } catch (error) {
    if (error instanceof DecodeBudgetExceeded || decodeLimitReached()) {
      return refusal(DECODE_LIMIT_CODE, DECODE_LIMIT_MESSAGE);
    }
    if (isAllocationFailure(error) && !OUTCOME_SENSITIVE_TOOL_NAMES.has(name)) {
      return refusal(MEMORY_LIMIT_CODE, MEMORY_LIMIT_MESSAGE);
    }
    if (error instanceof ToolRefusal || error instanceof FetchRefused) {
      return refusal(error.code, error.message);
    }
    if (error?.message && /intent|confirmed/i.test(error.message)) {
      // validateSigningIntent speaks for itself and says nothing about content.
      return refusal("INTENT_INVALID", error.message);
    }
    // Never surface a raw parser error: it can echo document content. The
    // cause carries the error class, a reason code and the top in-repository
    // frame only, and reaches the parent's call line (error-cause.mjs).
    return withCause(refusal("INTERNAL_ERROR", "That document could not be processed."), describeError(error));
  }
}

/** The tools that advertise an `upload` argument when Files is on: those that take one document as `file`. */
export function uploadToolNames({ signing = false } = {}) {
  return new Set((signing ? [...TOOLS, ...SIGNING_TOOLS] : TOOLS).filter(tool => tool.inputSchema.properties?.file).map(tool => tool.name));
}

export function listTools({ signing = false, files = false } = {}) {
  return {
    tools: (signing ? [...TOOLS, ...SIGNING_TOOLS] : TOOLS).map(({ name, description, inputSchema: baseSchema, annotations }) => {
      // With the Files extension on, single-document tools also accept a direct upload.
      const inputSchema = files && baseSchema.properties?.file ? { ...baseSchema, properties: { ...baseSchema.properties, upload: UPLOAD_PROPERTY } } : baseSchema;
      return {
      name,
      description: files ? withFilesRetention(description) : description,
      inputSchema: OUTPUT_TOOL_NAMES.has(name) ? { ...inputSchema, properties: { ...inputSchema.properties,
        output_mode: { type: "string", enum: ["inline", "download"], default: "inline", description: "Choose download for a user-facing result card; its PDF bytes stay out of model-visible text. Inline returns base64 for machine clients and backwards compatibility. Host download support must be tested." },
      } } : inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, ...annotations },
      _meta: {
        "openai/fileParams": name === "merge_pdfs" ? ["files"] : ["file"],
        ...(OUTPUT_TOOL_NAMES.has(name) ? { ui: { resourceUri: OUTPUT_RESOURCE_URI } } : {}),
      },
    }; }),
  };
}

export const SIGNING_INSTRUCTIONS =
  " This connection is linked to the person's Lumin account. To send a PDF for signature: find the boxes with detect_signature_zones, call prepare_lumin_request, show the person the disclosure and recipients, and ask them to confirm with the exact statement it returns. Only then call send_lumin_request with their own words and the time they confirmed. Never send without that confirmation, and never resend after an unknown outcome without checking first.";

/** The instructions with Files on: inline and URL inputs are still not stored, and uploads are held as F1 says. */
function filesInstructions() {
  return INSTRUCTIONS.replace(RETURNS_WITHOUT_STORING, `returns its result. PDF attachments, URLs and inline PDFs are processed in memory and not stored. ${FILES_RETENTION}`);
}

const KNOWN_TOOL_NAMES = new Set([...TOOLS, ...SIGNING_TOOLS].map(tool => tool.name));
const PDF_INPUT_KEYS = ["file", "files", "pdf_url", "pdf_base64", "upload"];

/** Which input form a call used, named by key only: never a value, URL or file name. */
export function callInputKind(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "none";
  const present = PDF_INPUT_KEYS.filter(key => args[key] !== undefined);
  if (present.length === 0) return "none";
  return present.length === 1 ? present[0] : "multiple";
}

/** The refusal code a tool result carries, "ok", or "upload_required". */
export function callOutcome(result) {
  if (result?.resultType === "upload_required") return "upload_required";
  if (!result?.isError) return "ok";
  const text = result.content?.find?.(item => item?.type === "text")?.text;
  return /^([A-Z][A-Z0-9_]{1,63}):/.exec(typeof text === "string" ? text : "")?.[1] ?? "UNCODED";
}

/**
 * One line per tool call so refusal rates can be broken down by tool and code.
 * It names the route, a known tool (anything else is "unknown"), the input form
 * by key, the outcome code and the time taken. It never carries arguments,
 * URLs, file names, document content or account details. A failure that
 * carries a cause (error-cause.mjs) adds `error=`, `reason=`, `at=` and `dep=`.
 */
export function callOutcomeLine({ route, name, args, outcome, ms, cause = null }) {
  const tool = KNOWN_TOOL_NAMES.has(name) ? name : "unknown";
  return `pdf-tools: call route=${route} tool=${tool} input=${callInputKind(args)} outcome=${outcome} ms=${Math.max(0, Math.round(ms))}${causeFields(cause)}\n`;
}

/**
 * One server per request. `signing` is set only by the authenticated
 * /mcp/sign route, with the Lumin access token it opened for this request.
 */
export function createRemoteServer({ dispatchTool = callTool, signing = null, era = "legacy", files = null, logCall = line => process.stderr.write(line) } = {}) {
  // The Files extension needs 2026-07-28 and a configured transfer store, and
  // is offered on the public route only: the signing route's upload state would
  // have to bind the Lumin principal first.
  const filesOn = era === "modern" && files !== null && !signing;
  // Skills over MCP is a 2026-07-28 extension, so only modern connections see
  // it. The skill describes the public tool set, so the signing connection,
  // which has more tools, does not offer it (P7). A skill that fails to load
  // drops only the skill, never the rest of the request.
  let skills = null;
  if (era === "modern" && !signing) {
    try { skills = hostedSkills(); } catch (error) { process.stderr.write(`skill unavailable: ${error?.name ?? "Error"}\n`); }
  }
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: {}, resources: {},
        ...((skills || filesOn) ? { extensions: { ...(skills ? { [SKILLS_EXTENSION]: {} } : {}), ...(filesOn ? { [FILES_EXTENSION]: files.capability } : {}) } } : {}),
      },
      instructions: signing ? INSTRUCTIONS + SIGNING_INSTRUCTIONS : filesOn ? filesInstructions() : INSTRUCTIONS,
    },
  );
  const context = signing ? { lumin: { accessToken: signing.luminAccessToken } } : {};

  const uploadable = filesOn ? uploadToolNames({ signing: Boolean(signing) }) : new Set();
  server.setRequestHandler("tools/list", async () => listTools({ signing: Boolean(signing), files: filesOn }));

  server.setRequestHandler("tools/call", async (request, extra) => {
    const started = Date.now();
    const call = { cause: null };
    const record = outcome => {
      try {
        logCall(callOutcomeLine({ route: signing ? "sign" : "public", name: request.params?.name, args: request.params?.arguments, outcome, ms: Date.now() - started, cause: call.cause }));
      } catch { /* a log line never changes a result */ }
    };
    let result;
    try {
      result = await handleToolCall(request, extra, call);
    } catch (error) {
      record("THREW");
      throw error;
    }
    // A cause is for the log line only; it never leaves the server.
    call.cause = takeCause(result) ?? call.cause;
    record(callOutcome(result));
    return result;
  });
  const handleToolCall = async (request, extra, call) => {
    const name = request.params?.name;
    const args = request.params?.arguments ?? {};
    const run = async callArgs => {
      const dispatched = await dispatchTool(name, callArgs, { signal: extra?.signal, ...context });
      call.cause = takeCause(dispatched) ?? call.cause;
      return dispatched;
    };
    if (!filesOn) return run(args);
    const declared = declaredFiles(extra?.mcpReq?.envelope);
    const nowSeconds = Math.floor(Date.now() / 1000);
    // Only the tools that advertise `upload` may open the upload flow; anything
    // else is refused before a target is issued.
    if (args.upload !== undefined && !uploadable.has(name)) {
      return refusal("UPLOAD_UNSUPPORTED_TOOL", "This tool does not take an upload. Tools that list an upload argument accept one PDF each.");
    }
    const result = args.upload !== undefined
      ? await files.handleUpload({ name, args, requestState: extra?.mcpReq?.requestState?.(), declared, nowSeconds, run })
      : await run(args);
    if (result?.resultType === "upload_required") return result;
    return files.offloadResult(result, { declared, nowSeconds, fileName: `${name}.pdf` });
  };
  server.setRequestHandler("resources/list", async () => ({ resources: [
    { uri: OUTPUT_RESOURCE_URI, name: "PDF Tools output", mimeType: "text/html;profile=mcp-app" },
    ...(skills ? skills.resources() : []),
  ] }));
  server.setRequestHandler("resources/read", async request => {
    if (skills && String(request.params?.uri ?? "").startsWith("skill:")) return skills.read(request.params.uri);
    if (request.params?.uri !== OUTPUT_RESOURCE_URI) throw new Error("Unknown UI resource");
    return outputResource();
  });
  if (skills) {
    server.setRequestHandler("skills/list", { params: skillParams("list") }, () => skills.list());
    server.setRequestHandler("skills/get", { params: skillParams("get") }, params => skills.get(params.uri));
  }

  return server;
}

export const testing = { TOOLS, resolveBytes, loadDocument };
