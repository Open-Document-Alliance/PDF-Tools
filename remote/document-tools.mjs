/** Stateless adapters over the existing PDF Tools byte and extraction engines. */
import { loadBoundedPdfjs } from "./pdfjs-bounded.mjs";
import { createHash } from "node:crypto";
import { PDFDocument, degrees } from "pdf-lib";
import { detectXfaFormInDocument, detectExistingSignatures } from "../server/helpers.js";
import { extractPdfLayoutForMarkdown } from "../server/layout-extraction.js";
import { renderPdfLayoutToMarkdown } from "../server/markdown-conversion.js";
import { createFetchBudget } from "./fetch-guard.mjs";
import { saveLiveDocument } from "./live-save.mjs";

export const MAX_READ_PAGES = 10;
const LOCAL_TOOLS = "https://github.com/Open-Document-Alliance/PDF-Tools";
const LOCAL_HINT = `Local PDF Tools may still read it: ${LOCAL_TOOLS}`;
/** PDF.js exception classes that mean the document could not be opened at all. */
const PDFJS_OPEN_FAILURES = new Set(["InvalidPDFException", "UnknownErrorException", "FormatError"]);
const pagesOf = total => `${total} ${total === 1 ? "page" : "pages"}`;
/** The extractor's own "start_page|end_page N is out of range (A-B)." message; B is PDF.js's page count. */
const EXTRACTOR_RANGE = /^(?:start|end)_page -?\d+ is out of range \(-?\d+-(-?\d+)\)\.$/;

/** PDF.js's page count from the extractor's range error, or null for any other error. */
export function extractorPageCount(error) {
  if (!(error instanceof Error) || error.constructor !== Error) return null;
  const match = EXTRACTOR_RANGE.exec(String(error.message));
  const count = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(count) ? count : null;
}

/**
 * The typed refusal for an error the text extractor threw, or null for an
 * error that is not understood (which stays INTERNAL_ERROR, with its cause
 * logged). Page-level failures are reported inside the extraction result, so
 * these are failures of the whole read. `treePages` is pdf-lib's count of the
 * page tree, which the requested range was checked against.
 */
export function layoutFailure(error, treePages) {
  const code = String(error?.code ?? "");
  // PDF.js, which reads the text, trusts the document's /Count; pdf-lib
  // counted the page tree. A document whose /Count is wrong gets two answers.
  // The extractor (server/layout-extraction.js, which eval oracles pin byte
  // for byte) reports PDF.js's count only in its own fixed range message.
  const declared = extractorPageCount(error);
  if (declared !== null && declared !== treePages) {
    const readable = declared >= 1
      ? `Text can be read from pages 1-${Math.min(declared, treePages)}; request a range within them, or use local PDF Tools for the rest: ${LOCAL_TOOLS}`
      : `Its text cannot be read here; use local PDF Tools: ${LOCAL_TOOLS}`;
    return { code: "PAGE_COUNT_INCONSISTENT", message: `This PDF's page count is inconsistent: its page tree holds ${pagesOf(treePages)}, but it declares ${declared}. ${readable}` };
  }
  // pdf-lib accepted the file but PDF.js could not open it.
  if (PDFJS_OPEN_FAILURES.has(error?.name)) return { code: "UNREADABLE", message: `That file could not be read as a PDF: its text could not be opened. ${LOCAL_HINT}` };
  if (code.startsWith("PASSWORD_")) {
    return { code: "ENCRYPTED", message: "That PDF is encrypted. This service never takes passwords; the local PDF Tools server (Claude plugin or desktop app) handles encrypted files on your own machine." };
  }
  // The extractor's own 20 second budget, which also bounds opening the document.
  if (code === "LAYOUT_DEADLINE") return { code: "PROCESSING_TIMEOUT", message: `That operation exceeded the hosted processing time limit. Request fewer pages, or use local PDF Tools: ${LOCAL_TOOLS}` };
  return null;
}
export const MAX_RETURNED_TEXT_BYTES = 50_000;
export const MAX_MERGE_DOCUMENTS = 5;
const MAX_MERGE_BYTES = 25 * 1024 * 1024;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const RANGE_PROPERTIES = {
  start_page: { type: "integer", minimum: 1, description: "First page, starting at 1. Default 1." },
  end_page: { type: "integer", minimum: 1, description: "Last page inclusive. Default first page. At most 10 pages per call. An end_page past the last page stops at the last page." },
};

export function createDocumentTools({ PDF_INPUT_PROPERTIES, resolveBytes, loadDocument, ok, ToolRefusal, MAX_PAGES, MAX_INLINE_PDF_BYTES }) {
  const fail = (code, message) => { throw new ToolRefusal(code, message); };
  function pageSelection(value, total) {
    if (!Array.isArray(value) || !value.length || value.length > MAX_PAGES
      || value.some(page => !Number.isSafeInteger(page) || page < 1 || page > total)
      || new Set(value).size !== value.length) {
      fail("INVALID_PAGES", "Supply unique 1-based page numbers within the document.");
    }
    return value;
  }
  const pageCount = total => `The document has ${pagesOf(total)}.`;
  // Models often ask for a generous range before they know the page count, so
  // an end_page past the last page is clamped (and the result says so). A
  // start_page past the end, or a malformed range, is still refused, and the
  // refusal names the page count so the next call can be right.
  function range(args, total) {
    const start = args.start_page ?? 1;
    const requestedEnd = args.end_page ?? start;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start < 1 || requestedEnd < start) {
      fail("INVALID_PAGE_RANGE", `Request whole page numbers from 1, with end_page not before start_page. ${pageCount(total)}`);
    }
    if (start > total) {
      fail("INVALID_PAGE_RANGE", `start_page ${start} is past the last page. ${pageCount(total)}`);
    }
    const end = Math.min(requestedEnd, total);
    if (end - start + 1 > MAX_READ_PAGES) {
      fail("INVALID_PAGE_RANGE", `Request at most ${MAX_READ_PAGES} pages per call. ${pageCount(total)}`);
    }
    return { start, end, requestedEnd };
  }
  function clampNote({ start_page: start, end_page: end, requested_end_page: requestedEnd, total_pages: total }) {
    if (requestedEnd === end) return "";
    const returned = start === end ? `page ${start}` : `pages ${start}-${end}`;
    return `Document has ${pagesOf(total)}; returned ${returned} (requested ${start}-${requestedEnd}).`;
  }
  const withNote = (coverage, text) => {
    const note = clampNote(coverage);
    return note ? `${note}\n\n${text}` : text;
  };
  async function input(args, fetchOptions) {
    const bytes = await resolveBytes(args, fetchOptions);
    const document = await loadDocument(bytes);
    return { bytes, document, source: { sha256: sha256(bytes), size_bytes: bytes.length, page_count: document.getPageCount() } };
  }
  async function layout(args) {
    const { bytes, document, source } = await input(args);
    const { start, end, requestedEnd } = range(args, document.getPageCount());
    // Bounded decoders, and verbosity 0 so parser warnings carry no document values into logs.
    const pdfjsLib = await loadBoundedPdfjs();
    let extracted;
    try {
      extracted = await extractPdfLayoutForMarkdown({
        pdfjsLib, pdfBytes: bytes, sourcePath: "request.pdf", sourceFileName: "request.pdf",
        sourceSha256: source.sha256, requestedStartPage: start, requestedEndPage: end,
        maxItems: 2000, maxCharacters: 40000, maxOutputCharacters: 100000, deadlineMs: 20000,
      });
    } catch (error) {
      const refused = layoutFailure(error, source.page_count);
      if (refused) fail(refused.code, refused.message);
      throw error;
    }
    return { extracted, source, coverage: {
      start_page: start, end_page: end, requested_end_page: requestedEnd, total_pages: source.page_count,
      unselected_pages: source.page_count - (end - start + 1),
      whole_document_selected: start === 1 && end === source.page_count,
    } };
  }
  function boundedText(text) {
    if (Buffer.byteLength(text, "utf8") > MAX_RETURNED_TEXT_BYTES) {
      fail("OUTPUT_TOO_LARGE", "The selected text exceeds the output limit. Request fewer pages.");
    }
    return text;
  }
  function mutationAllowed(document) {
    if (detectXfaFormInDocument(document).present) fail("XFA_DOCUMENT", "Page changes are refused for XFA PDFs because this engine cannot preserve the XFA layer.");
    if (detectExistingSignatures(document).present) {
      fail("SIGNED_DOCUMENT", "This PDF has a detected signature field. Page changes could invalidate it; use the local review workflow.");
    }
  }
  async function output(document, source, extra) {
    const bytes = await saveLiveDocument(document);
    if (bytes.length > MAX_INLINE_PDF_BYTES) fail("OUTPUT_TOO_LARGE", "The result exceeds the 3 MB output limit. Select fewer pages or use local PDF Tools.");
    return ok("Created a new PDF copy. The source was not changed.", {
      ...extra, source, output: { sha256: sha256(bytes), size_bytes: bytes.length, page_count: document.getPageCount() },
      pdf_base64: Buffer.from(bytes).toString("base64"),
    });
  }
  const readTool = (name, title, description, properties, required, handler) => ({
    name, description, inputSchema: { type: "object", properties: { ...PDF_INPUT_PROPERTIES, ...properties }, required },
    annotations: { title, readOnlyHint: true }, handler,
  });
  const pagesSchema = { type: "array", minItems: 1, maxItems: MAX_PAGES, uniqueItems: true, items: { type: "integer", minimum: 1 } };
  return [
    readTool("get_pdf_info", "Get PDF Info", "Use this to inspect an explicitly supplied PDF's page count, page sizes, rotation, form count and exact source identity. Runs remotely without storing the PDF.", {}, [], async args => {
      const { document, source } = await input(args);
      // pdf-lib parses lazily, so a damaged page or form dictionary first fails here.
      let pages;
      let formFieldCount;
      try {
        pages = document.getPages().map((page, index) => ({ page: index + 1, ...page.getSize(), rotation: page.getRotation().angle }));
        formFieldCount = document.getForm().getFields().length;
      } catch {
        fail("UNREADABLE", `That file could not be read as a PDF: its page or form structure is damaged. ${LOCAL_HINT}`);
      }
      return ok(`PDF with ${source.page_count} pages.`, { source, pages, form_field_count: formFieldCount });
    }),
    readTool("read_pdf_pages", "Read PDF Pages", "Use this to read text from up to 10 selected PDF pages. Reports exact source, page coverage, extraction errors and truncation. No OCR; empty text is not proof of an empty page.", RANGE_PROPERTIES, [], async args => {
      const { extracted, source, coverage } = await layout(args);
      const pages = extracted.pages.map(page => ({ page: page.page, text: page.flow_text, extraction_status: page.extraction_status, truncation: page.truncation, errors: page.errors, limitations: page.limitations }));
      const text = pages.map(page => `Page ${page.page}\n${page.text}`).join("\n\n");
      return ok(boundedText(withNote(coverage, text || "No text layer was returned. OCR was not performed.")), { source, coverage, pages, extraction_status: extracted.extraction_status, truncation: extracted.truncation, ocr_performed: false });
    }),
    readTool("search_pdf_text", "Search PDF Text", "Use this to find literal text in up to 10 selected PDF pages, with page numbers and excerpts. A no-match result applies only to the selected extracted text, not unseen or image-only content.", { ...RANGE_PROPERTIES, query: { type: "string", minLength: 1, maxLength: 200 } }, ["query"], async args => {
      if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 200) fail("INVALID_QUERY", "Supply nonempty literal text of at most 200 characters.");
      const { extracted, source, coverage } = await layout(args);
      const matches = [];
      let observed = 0;
      for (const page of extracted.pages) {
        let offset = 0;
        for (;;) {
          const found = page.flow_text.indexOf(args.query, offset);
          if (found === -1) break;
          observed++;
          if (matches.length < 100) matches.push({ page: page.page, offset: found, quote: page.flow_text.slice(Math.max(0, found - 80), found + args.query.length + 80) });
          offset = found + args.query.length;
        }
      }
      return ok(withNote(coverage, `Found ${observed} literal matches in the selected text. Unselected and image-only content was not searched.`), {
        source, coverage, matches, observed_matches: observed, omitted_matches: observed - matches.length,
        extraction_status: extracted.extraction_status, truncation: extracted.truncation, ocr_performed: false,
      });
    }),
    readTool("convert_pdf_to_markdown", "Convert PDF to Markdown", "Use this to convert up to 10 PDF pages to source-backed Markdown with the existing PDF Tools renderer. Reports gaps for ambiguous tables, math, images and absent text. No OCR or completeness claim.", RANGE_PROPERTIES, [], async args => {
      const { extracted, source, coverage } = await layout(args);
      let conversion;
      try {
        conversion = renderPdfLayoutToMarkdown(extracted, { maxMarkdownBytes: MAX_RETURNED_TEXT_BYTES });
      } catch (error) {
        if (error instanceof RangeError && /^Markdown output is .* exceeds maxMarkdownBytes/.test(error.message)) {
          fail("OUTPUT_TOO_LARGE", "The selected Markdown exceeds the output limit. Request fewer pages.");
        }
        throw error;
      }
      return ok(boundedText(withNote(coverage, conversion.markdown)), { source, coverage, ...conversion, ocr_performed: false });
    }),
    {
      name: "select_pdf_pages", description: "Use this to split or reorder a PDF by listing the exact pages to keep in their desired order. Returns a new copy, never modifies the source. Duplicate pages and signed/XFA documents are refused.",
      inputSchema: { type: "object", properties: { ...PDF_INPUT_PROPERTIES, page_numbers: pagesSchema }, required: ["page_numbers"] },
      annotations: { title: "Select PDF Pages", readOnlyHint: false }, async handler(args) {
        const { document, source } = await input(args);
        mutationAllowed(document);
        const selected = pageSelection(args.page_numbers, source.page_count);
        const copy = await PDFDocument.create();
        for (const page of await copy.copyPages(document, selected.map(number => number - 1))) copy.addPage(page);
        return output(copy, source, { selected_page_numbers: selected, omitted_page_numbers: Array.from({ length: source.page_count }, (_, i) => i + 1).filter(page => !selected.includes(page)), limitations: ["Copies page content, not the original document's form structure, bookmarks or document metadata."] });
      },
    },
    {
      name: "rotate_pdf_pages", description: "Use this to rotate selected pages clockwise by 90, 180 or 270 degrees and return a new PDF copy. Supply exact page numbers. Signed and XFA documents are refused.",
      inputSchema: { type: "object", properties: { ...PDF_INPUT_PROPERTIES, page_numbers: pagesSchema, rotation: { type: "integer", enum: [90, 180, 270] } }, required: ["page_numbers", "rotation"] },
      annotations: { title: "Rotate PDF Pages", readOnlyHint: false }, async handler(args) {
        const { document, source } = await input(args);
        mutationAllowed(document);
        const selected = pageSelection(args.page_numbers, source.page_count);
        if (![90, 180, 270].includes(args.rotation)) fail("INVALID_ROTATION", "Use 90, 180 or 270 clockwise degrees.");
        for (const number of selected) {
          const page = document.getPage(number - 1);
          page.setRotation(degrees((page.getRotation().angle + args.rotation) % 360));
        }
        return output(document, source, { rotated_page_numbers: selected, clockwise_degrees: args.rotation });
      },
    },
    {
      name: "merge_pdfs", description: "Use this to combine 2 to 5 explicitly supplied PDF attachments in the listed order. Returns a new copy. Combined input is limited to 25 MB/200 pages and output to 3 MB. Signed or XFA sources are refused.",
      inputSchema: { type: "object", properties: { files: { type: "array", minItems: 2, maxItems: MAX_MERGE_DOCUMENTS, items: PDF_INPUT_PROPERTIES.file } }, required: ["files"] },
      annotations: { title: "Merge PDFs", readOnlyHint: false }, async handler(args) {
        if (!Array.isArray(args.files) || args.files.length < 2 || args.files.length > MAX_MERGE_DOCUMENTS) fail("INVALID_FILES", "Supply 2 to 5 PDF attachments in the desired order.");
        const combined = await PDFDocument.create();
        const sources = [];
        let bytes = 0;
        const budget = createFetchBudget();
        try {
          for (const file of args.files) {
            const admitted = await input({ file }, { budget });
            bytes += admitted.source.size_bytes;
            if (bytes > MAX_MERGE_BYTES || combined.getPageCount() + admitted.source.page_count > MAX_PAGES) fail("MERGE_LIMIT", "Combined input exceeds 25 MB or 200 pages.");
            mutationAllowed(admitted.document);
            for (const page of await combined.copyPages(admitted.document, admitted.document.getPageIndices())) combined.addPage(page);
            sources.push(admitted.source);
          }
          return output(combined, sources, { limitations: ["Copies page content, not the source documents' form structures, bookmarks or document metadata."] });
        } finally {
          budget.close();
        }
      },
    },
  ];
}
