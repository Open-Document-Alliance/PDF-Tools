import { createMcpHandler } from "@modelcontextprotocol/server";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { PDFDocument } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CAUSE_KEY, causeFields, describeError, describeEvent, takeCause, testing as causeTesting, withCause } from "../remote/error-cause.mjs";
import { extractorPageCount, layoutFailure } from "../remote/document-tools.mjs";
import { fetchPdfBytes } from "../remote/fetch-guard.mjs";
import { createIsolatedDispatcher, exitReason } from "../remote/isolated-tool.mjs";
import { callTool, callOutcomeLine, createRemoteServer } from "../remote/server.mjs";

// An unexpected failure inside a hosted tool is answered INTERNAL_ERROR, and
// its cause now reaches the call line as error=, reason=, at= and dep=. Those
// fields come from code only. A document cannot put text into them: these
// tests plant a sentinel in the document, in the error's message, name, code
// and stack, and in forged stack frames, and require it never to appear.

const MODERN = "2026-07-28";
const SENTINEL = "QZXSENTINELdocumentWords";
const REPO = causeTesting.REPO_ROOT;
const CALL_LINE = /^pdf-tools: call route=(public|sign) tool=[a-z0-9_]+ input=[a-z0-9_]+ outcome=[A-Za-z_]+ ms=\d+(?: error=[A-Za-z0-9]+ reason=[A-Z0-9_]+ at=(?:none|(?:remote|server)\/[A-Za-z0-9_./-]+\.m?js:\d+) dep=(?:none|[@a-z0-9._/-]+))?\n$/;

function rpc(handler) {
  let id = 0;
  return async (method, params = {}) => {
    const body = { jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "synthetic-cause-test", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    } } };
    const response = await handler.fetch(new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify(body), headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MODERN, "mcp-method": method,
      ...(method === "tools/call" ? { "mcp-name": params.name } : {}),
    } }));
    const raw = await response.text();
    return { raw, json: JSON.parse(raw.startsWith("{") ? raw : raw.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("")) };
  };
}

/** A synthetic one-page PDF whose text, title and file name carry the sentinel. */
async function sentinelPdf() {
  const document = await PDFDocument.create();
  document.setTitle(`${SENTINEL} title`);
  const page = document.addPage([300, 300]);
  page.drawText(`${SENTINEL} body text`, { x: 20, y: 150, size: 10 });
  return Buffer.from(await document.save()).toString("base64");
}

/** Synthetic PDF text with an object tree we choose, for page-tree cases. */
function treePdf(pagesDict, kids = 3) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", pagesDict];
  for (let index = 0; index < kids; index += 1) objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents ${3 + kids + index} 0 R /Resources << /Font << /F1 ${3 + 2 * kids} 0 R >> >> >>`);
  for (let index = 0; index < kids; index += 1) { const text = `BT /F1 12 Tf 20 150 Td (page ${index + 1}) Tj ET`; objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`); }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => { const at = pdf.length; pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1").toString("base64");
}

const code = result => result.content[0].text.split(":")[0];
afterEach(() => vi.restoreAllMocks());

describe("describeError", () => {
  it("names the class, a reason code and the top in-repository frame", async () => {
    const error = await fetchPdfBytes("not a url").catch(caught => caught);
    const cause = describeError(error);
    expect(cause).toMatchObject({ error: "FetchRefused", reason: "INVALID_URL", dep: "none" });
    expect(cause.at).toMatch(/^remote\/fetch-guard\.mjs:\d+$/);
  });

  it("classifies a stack overflow without reading the message into the cause", () => {
    const recurse = depth => recurse(depth + 1);
    let overflow;
    try { recurse(0); } catch (error) { overflow = error; }
    expect(describeError(overflow)).toMatchObject({ error: "RangeError", reason: "STACK_OVERFLOW" });
  });

  it("keeps only upper-case identifier codes, and only the constructor's own class name", () => {
    expect(describeError(Object.assign(new Error("x"), { code: "PAGE_OUT_OF_RANGE" })).reason).toBe("PAGE_OUT_OF_RANGE");
    for (const odd of [`${SENTINEL}`, "lower_case", "WITH SPACE", "X".repeat(80), 42, { toString: () => SENTINEL }]) {
      expect(describeError(Object.assign(new Error(SENTINEL), { code: odd })).reason).toBe("UNCLASSIFIED");
    }
    const named = Object.assign(new TypeError(SENTINEL), { name: SENTINEL });
    expect(describeError(named).error).toBe("TypeError");
  });

  it("never turns a frame imitated in a message into a location", () => {
    const fake = `\n    at forged (file://${REPO}server/${SENTINEL}.js:12:3)\n    at forged (${REPO}remote/${SENTINEL}.mjs:9:1)`;
    const atCreation = new Error(`parser said ${fake}`);
    const mutated = new Error("plain");
    mutated.stack = `Error: plain${fake}\n    at real (${REPO}remote/server.mjs:10:5)`;
    const onlyForged = new Error("x");
    onlyForged.stack = `Error: x${fake}`;
    for (const error of [atCreation, mutated, onlyForged]) {
      const cause = describeError(error);
      expect(JSON.stringify(cause)).not.toContain(SENTINEL);
      expect(cause.at === "none" || /^(remote|server)\/[a-z-]+\.m?js:\d+$/.test(cause.at)).toBe(true);
    }
    expect(describeError(mutated).at).toBe("remote/server.mjs:10");
  });

  it("names a dependency only when it is a real installed package", () => {
    const real = new Error("x");
    real.stack = `Error: x\n    at parse (${REPO}node_modules/pdf-lib/cjs/core/errors.js:38:24)\n    at load (${REPO}remote/server.mjs:160:5)`;
    expect(describeError(real)).toMatchObject({ dep: "pdf-lib", at: "remote/server.mjs:160" });
    const forged = new Error("x");
    forged.stack = `Error: x\n    at parse (${REPO}node_modules/${SENTINEL.toLowerCase()}/index.js:1:1)`;
    expect(describeError(forged)).toMatchObject({ dep: "none", at: "none" });
  });

  it("never throws, whatever it is given", () => {
    const hostile = new Proxy({}, { get: () => { throw new Error(SENTINEL); } });
    for (const odd of [undefined, null, 3, SENTINEL, hostile, Object.create(null)]) {
      const cause = describeError(odd);
      expect(JSON.stringify(cause)).not.toContain(SENTINEL);
      expect(causeFields(cause)).toMatch(/^ error=\w+ reason=[A-Z_]+ at=none dep=none$/);
    }
  });
});

describe("causeFields", () => {
  it("re-checks every value, so a cause that crossed a process boundary cannot add text", () => {
    const fields = causeFields({ error: `X ${SENTINEL}`, reason: `A\n${SENTINEL}`, at: `server/../${SENTINEL}.js:1`, dep: `${SENTINEL} x` });
    expect(fields).toBe(" error=Error reason=UNCLASSIFIED at=none dep=none");
    expect(causeFields({ error: "RangeError", reason: "STACK_OVERFLOW", at: "server/helpers.js:12", dep: "pdf-lib" })).toBe(" error=RangeError reason=STACK_OVERFLOW at=server/helpers.js:12 dep=pdf-lib");
    expect(causeFields(null)).toBe("");
    expect(causeFields(describeEvent(`CHILD ${SENTINEL}`))).toBe(" error=none reason=UNCLASSIFIED at=none dep=none");
  });

  it("is appended to the call line only for a call that has a cause", () => {
    const plain = callOutcomeLine({ route: "public", name: "read_pdf_pages", args: {}, outcome: "ok", ms: 3 });
    expect(plain).toBe("pdf-tools: call route=public tool=read_pdf_pages input=none outcome=ok ms=3\n");
    const failed = callOutcomeLine({ route: "public", name: "read_pdf_pages", args: { pdf_url: "https://x.invalid/a.pdf" }, outcome: "INTERNAL_ERROR", ms: 3,
      cause: { error: "Error", reason: "UNCLASSIFIED", at: "server/layout-extraction.js:5109", dep: "none" } });
    expect(failed).toBe("pdf-tools: call route=public tool=read_pdf_pages input=pdf_url outcome=INTERNAL_ERROR ms=3 error=Error reason=UNCLASSIFIED at=server/layout-extraction.js:5109 dep=none\n");
    expect(failed).toMatch(CALL_LINE);
  });

  it("survives the child's IPC serialization unchanged", () => {
    const result = withCause({ isError: true, content: [{ type: "text", text: "INTERNAL_ERROR: That document could not be processed." }] }, { error: "Error", reason: "UNCLASSIFIED", at: "remote/server.mjs:1", dep: "none" });
    const crossed = deserialize(serialize(result));
    expect(takeCause(crossed)).toEqual({ error: "Error", reason: "UNCLASSIFIED", at: "remote/server.mjs:1", dep: "none" });
    expect(crossed).not.toHaveProperty(CAUSE_KEY);
  });
});

describe("INTERNAL_ERROR end to end", () => {
  it("logs the cause, never document-derived text, and keeps the cause out of the reply", async () => {
    const pdf = await sentinelPdf();
    // An unexpected failure deep in a tool: its message, name and code carry document text.
    vi.spyOn(PDFDocument.prototype, "copyPages").mockImplementation(() => {
      throw Object.assign(new Error(`could not copy ${SENTINEL}\n    at x (file://${REPO}server/${SENTINEL}.js:1:1)`), { name: SENTINEL, code: SENTINEL.toLowerCase() });
    });
    const lines = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handler = createMcpHandler(({ era }) => createRemoteServer({ era, dispatchTool: callTool, logCall: line => lines.push(line) }));
    const { raw, json } = await rpc(handler)("tools/call", { name: "select_pdf_pages", arguments: { pdf_base64: pdf, page_numbers: [1] } });
    stderr.mockRestore();
    expect(json.result.isError).toBe(true);
    expect(code(json.result)).toBe("INTERNAL_ERROR");
    expect(raw).not.toContain(CAUSE_KEY);
    expect(raw).not.toContain(SENTINEL);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(CALL_LINE);
    expect(lines[0]).toMatch(/ outcome=INTERNAL_ERROR ms=\d+ error=Error reason=UNCLASSIFIED at=remote\/document-tools\.mjs:\d+ dep=none\n$/);
    expect(lines[0]).not.toContain(SENTINEL);
    expect(lines[0]).not.toMatch(/JVBERi|copy|title|body/i);
    // Nothing went to stderr either: the old per-failure line is gone.
    expect(stderr.mock.calls.flat().join("")).not.toContain(SENTINEL);
  });

  it("carries a cause from a real worker through the dispatcher to the call line", async () => {
    const dispatch = createIsolatedDispatcher({ workerFactory: options => new Worker(`
      const { parentPort } = require("node:worker_threads");
      parentPort.postMessage({ isError: true, content: [{ type: "text", text: "INTERNAL_ERROR: That document could not be processed." }],
        ${JSON.stringify(CAUSE_KEY)}: { error: "TypeError", reason: "NULL_PROPERTY_READ", at: "server/helpers.js:7", dep: "pdfjs-dist" } });
    `, { ...options, eval: true }) });
    const lines = [];
    const handler = createMcpHandler(({ era }) => createRemoteServer({ era, dispatchTool: dispatch, logCall: line => lines.push(line) }));
    const { raw } = await rpc(handler)("tools/call", { name: "read_pdf_pages", arguments: { pdf_url: `https://example.invalid/${SENTINEL}.pdf` } });
    expect(raw).not.toContain(CAUSE_KEY);
    expect(lines[0]).toMatch(/ input=pdf_url outcome=INTERNAL_ERROR ms=\d+ error=TypeError reason=NULL_PROPERTY_READ at=server\/helpers\.js:7 dep=pdfjs-dist\n$/);
    expect(lines[0]).not.toContain(SENTINEL);
  });

  it("names how a worker ended when it ends without a result", async () => {
    const dispatch = createIsolatedDispatcher({ workerFactory: options => new Worker("process.exit(7)", { ...options, eval: true }) });
    const lines = [];
    const handler = createMcpHandler(({ era }) => createRemoteServer({ era, dispatchTool: dispatch, logCall: line => lines.push(line) }));
    await rpc(handler)("tools/call", { name: "convert_pdf_to_markdown", arguments: { pdf_url: "https://example.invalid/a.pdf" } });
    expect(lines[0]).toMatch(/ outcome=PROCESSING_FAILED ms=\d+ error=none reason=CHILD_EXIT_7 at=none dep=none\n$/);
    expect(exitReason(null, "SIGKILL")).toBe("CHILD_SIGNAL_SIGKILL");
    expect(exitReason(undefined, `SIG${SENTINEL}`)).toBe("CHILD_EXIT_UNKNOWN");
  });
});

describe("the INTERNAL_ERROR paths found on bfa6a918 now refuse with a typed code", () => {
  it("a /Count lower than the page tree: pages pdf-lib finds but PDF.js does not", async () => {
    const pdf = treePdf("<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 1 >>");
    for (const tool of ["read_pdf_pages", "convert_pdf_to_markdown", "search_pdf_text"]) {
      const result = await callTool(tool, { pdf_base64: pdf, start_page: 1, end_page: 3, query: "page" });
      expect(code(result)).toBe("PAGE_COUNT_INCONSISTENT");
      expect(result.content[0].text).toContain("pages 1-1");
      expect(takeCause(result)).toBeNull();
    }
    // The pages both readers agree on still read.
    expect((await callTool("read_pdf_pages", { pdf_base64: pdf })).isError).toBeFalsy();
  });

  it("a page tree pdf-lib cannot walk: /Pages not a dictionary, /Kids missing, a cycle", async () => {
    const cases = [
      treePdf("[1 2 3]", 0),
      treePdf("<< /Type /Pages /Count 2 >>", 0),
      treePdf("<< /Type /Pages /Kids [3 0 R 2 0 R] /Count 2 >>", 1),
    ];
    for (const pdf of cases) {
      for (const tool of ["get_pdf_info", "read_pdf_pages", "convert_pdf_to_markdown"]) {
        expect(code(await callTool(tool, { pdf_base64: pdf }))).toBe("UNREADABLE");
      }
    }
  });

  it("maps whole-read failures of the text extractor, and leaves anything else to INTERNAL_ERROR", () => {
    expect(layoutFailure(new Error("end_page 5 is out of range (1-2)."), 5)).toMatchObject({ code: "PAGE_COUNT_INCONSISTENT" });
    expect(layoutFailure(new Error("start_page 1 is out of range (1--1)."), 3).message).toContain("cannot be read here");
    // Same count on both sides is a range error of ours, not the document's: not mapped.
    expect(layoutFailure(new Error("end_page 4 is out of range (1-3)."), 3)).toBeNull();
    // Only the extractor's exact message from a plain Error counts.
    expect(extractorPageCount(new Error(`end_page 5 is out of range (1-2). ${SENTINEL}`))).toBeNull();
    expect(extractorPageCount(new TypeError("end_page 5 is out of range (1-2)."))).toBeNull();
    expect(extractorPageCount({ message: "end_page 5 is out of range (1-2)." })).toBeNull();
    for (const name of ["InvalidPDFException", "UnknownErrorException", "FormatError"]) {
      expect(layoutFailure(Object.assign(new Error(SENTINEL), { name }), 1)).toMatchObject({ code: "UNREADABLE" });
    }
    expect(layoutFailure(Object.assign(new Error("x"), { code: "PASSWORD_REQUIRED" }), 1)).toMatchObject({ code: "ENCRYPTED" });
    expect(layoutFailure(Object.assign(new Error("x"), { code: "LAYOUT_DEADLINE" }), 1)).toMatchObject({ code: "PROCESSING_TIMEOUT" });
    expect(layoutFailure(new TypeError(SENTINEL), 1)).toBeNull();
    for (const mapped of ["InvalidPDFException", "FormatError"]) expect(JSON.stringify(layoutFailure(Object.assign(new Error(SENTINEL), { name: mapped }), 1))).not.toContain(SENTINEL);
  });

  it("a file PDF.js cannot open after pdf-lib accepted it", async () => {
    // The mutation run that diagnosed this zeroed one byte of the trailer
    // keyword: pdf-lib still finds the catalog, PDF.js cannot find its root.
    // On bfa6a918 get_pdf_info answered and both text tools gave INTERNAL_ERROR.
    const document = await PDFDocument.create();
    document.addPage([200, 200]).drawText("synthetic", { x: 10, y: 100, size: 10 });
    const text = Buffer.from(await document.save({ useObjectStreams: false })).toString("latin1");
    const broken = Buffer.from(text.replace("trailer", "tr\0iler"), "latin1").toString("base64");
    expect((await callTool("get_pdf_info", { pdf_base64: broken })).isError).toBeFalsy();
    for (const tool of ["read_pdf_pages", "convert_pdf_to_markdown"]) {
      const result = await callTool(tool, { pdf_base64: broken });
      expect(code(result)).toBe("UNREADABLE");
      expect(result.content[0].text).toContain("its text could not be opened");
    }
  });
});

describe("the extractor message the page-count refusal reads", () => {
  it("is still the extractor's text, so the mapping cannot silently stop working", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(fileURLToPath(new URL("../server/layout-extraction.js", import.meta.url)), "utf8");
    expect(source).toContain("throw new Error(`start_page ${requestedStartPage} is out of range (1-${totalPages}).`);");
    expect(source).toContain("throw new Error(`end_page ${requestedEndPage} is out of range (${requestedStartPage}-${totalPages}).`);");
  });
});

describe("scope", () => {
  it("the cause module reads no environment and writes nothing", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(fileURLToPath(new URL("../remote/error-cause.mjs", import.meta.url)), "utf8");
    expect(source).not.toMatch(/process\.env|writeFile|appendFile|process\.stderr|process\.stdout|console\./);
  });
});
