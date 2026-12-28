import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

import { callInputKind, callOutcome, callOutcomeLine, callTool, createRemoteServer, INSTRUCTIONS, listTools, NO_PDF_GUIDANCE } from "../remote/server.mjs";

// One line per hosted tool call, so the directory's tool error rate can be
// broken down by tool and refusal code. The line names keys and codes only:
// never an argument value, URL, file name or document content.

const MODERN = "2026-07-28";
const SECRET_URL = "https://example.invalid/private/claims-form-secret-token.pdf";
const LINE = /^pdf-tools: call route=(public|sign) tool=[a-z0-9_]+ input=[a-z0-9_]+ outcome=[A-Za-z_]+ ms=\d+\n$/;

function rpc(handler) {
  let id = 0;
  return async (method, params = {}) => {
    const body = { jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "synthetic-outcome-test", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    } } };
    const response = await handler.fetch(new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify(body), headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MODERN, "mcp-method": method,
      ...(method === "tools/call" ? { "mcp-name": params.name } : {}),
    } }));
    const raw = await response.text();
    return JSON.parse(raw.startsWith("{") ? raw : raw.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join(""));
  };
}

describe("callInputKind", () => {
  it("names the input form by key only", () => {
    expect(callInputKind({ pdf_url: SECRET_URL })).toBe("pdf_url");
    expect(callInputKind({ pdf_base64: "JVBERi0=" })).toBe("pdf_base64");
    expect(callInputKind({ file: { file_id: "f", download_url: SECRET_URL } })).toBe("file");
    expect(callInputKind({ files: [{}, {}] })).toBe("files");
    expect(callInputKind({ upload: {} })).toBe("upload");
    expect(callInputKind({ pdf_url: SECRET_URL, pdf_base64: "JVBERi0=" })).toBe("multiple");
    expect(callInputKind({ start_page: 1 })).toBe("none");
    for (const odd of [undefined, null, "x", [], 3]) expect(callInputKind(odd)).toBe("none");
  });
});

describe("callOutcome", () => {
  it("reads the refusal code, ok, or upload_required", () => {
    expect(callOutcome({ content: [{ type: "text", text: "fine" }] })).toBe("ok");
    expect(callOutcome({ isError: true, content: [{ type: "text", text: "MISSING_INPUT: No PDF arrived." }] })).toBe("MISSING_INPUT");
    expect(callOutcome({ isError: true, content: [{ type: "text", text: "something unexpected" }] })).toBe("UNCODED");
    expect(callOutcome({ isError: true })).toBe("UNCODED");
    expect(callOutcome({ resultType: "upload_required" })).toBe("upload_required");
  });
});

describe("callOutcomeLine", () => {
  it("carries no argument values and names only known tools", () => {
    const line = callOutcomeLine({ route: "public", name: "read_pdf_pages", args: { pdf_url: SECRET_URL, start_page: 2 }, outcome: "FETCH_FAILED", ms: 12.6 });
    expect(line).toBe("pdf-tools: call route=public tool=read_pdf_pages input=pdf_url outcome=FETCH_FAILED ms=13\n");
    expect(line).not.toContain("example.invalid");
    const odd = callOutcomeLine({ route: "public", name: "read me\nsecret", args: {}, outcome: "UNKNOWN_TOOL", ms: -4 });
    expect(odd).toBe("pdf-tools: call route=public tool=unknown input=none outcome=UNKNOWN_TOOL ms=0\n");
  });
});

describe("the tools/call handler", () => {
  it("logs one line per call, for successes, refusals and throws, and returns the result unchanged", async () => {
    const lines = [];
    const results = [
      { content: [{ type: "text", text: "ok" }] },
      { isError: true, content: [{ type: "text", text: "INVALID_FILE: nope" }] },
    ];
    let call = 0;
    const dispatchTool = async () => {
      if (call === 2) { call += 1; throw new Error("boom"); }
      return results[call++];
    };
    const handler = createMcpHandler(({ era }) => createRemoteServer({ era, dispatchTool, logCall: line => lines.push(line) }));
    const send = rpc(handler);
    const first = await send("tools/call", { name: "get_pdf_info", arguments: { pdf_url: SECRET_URL } });
    expect(first.result.content[0].text).toBe("ok");
    const second = await send("tools/call", { name: "get_pdf_info", arguments: { file: { file_id: "x", download_url: SECRET_URL } } });
    expect(second.result.isError).toBe(true);
    const third = await send("tools/call", { name: "search_pdf_text", arguments: { pdf_base64: "JVBERi0=", query: "private words" } });
    const unlogged = await rpc(createMcpHandler(({ era }) => createRemoteServer({ era, dispatchTool: async () => { throw new Error("boom"); }, logCall: () => {} })))(
      "tools/call", { name: "search_pdf_text", arguments: { pdf_base64: "JVBERi0=", query: "private words" } });
    expect(third.error ?? third.result).toEqual(unlogged.error ?? unlogged.result);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).toMatch(LINE);
      expect(line).not.toMatch(/example\.invalid|private words|JVBERi0/);
    }
    expect(lines[0]).toContain("tool=get_pdf_info input=pdf_url outcome=ok");
    expect(lines[1]).toContain("tool=get_pdf_info input=file outcome=INVALID_FILE");
    expect(lines[2]).toContain("tool=search_pdf_text input=pdf_base64 outcome=THREW");
  });

  it("names the signing route", async () => {
    const lines = [];
    const handler = createMcpHandler(({ era }) => createRemoteServer({ era, signing: { luminAccessToken: "synthetic-token" }, dispatchTool: async () => ({ content: [{ type: "text", text: "ok" }] }), logCall: line => lines.push(line) }));
    await rpc(handler)("tools/call", { name: "check_lumin_status", arguments: { operation_id: "op-private" } });
    expect(lines).toEqual([expect.stringMatching(/^pdf-tools: call route=sign tool=check_lumin_status input=none outcome=ok ms=\d+\n$/)]);
    expect(lines[0]).not.toMatch(/synthetic-token|op-private/);
  });

  it("a failing logger never changes the result", async () => {
    const handler = createMcpHandler(({ era }) => createRemoteServer({ era, dispatchTool: async () => ({ content: [{ type: "text", text: "ok" }] }), logCall: () => { throw new Error("log down"); } }));
    const reply = await rpc(handler)("tools/call", { name: "get_pdf_info", arguments: {} });
    expect(reply.result.content[0].text).toBe("ok");
  });
});

describe("refusals for a PDF that did not arrive", () => {
  const textOf = result => result.content[0].text;

  it("MISSING_INPUT tells the model to ask for a public link or the local plugin, not to retry", async () => {
    const result = await callTool("get_pdf_info", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^MISSING_INPUT: /);
    expect(textOf(result)).toContain(NO_PDF_GUIDANCE);
  });

  it("INVALID_FILE says the same, for a made-up attachment and a non-HTTPS one", async () => {
    for (const file of [{ file_name: "statement.pdf" }, { file_id: "x", download_url: "http://example.invalid/a.pdf" }]) {
      const result = await callTool("get_pdf_info", { file });
      expect(textOf(result)).toMatch(/^INVALID_FILE: /);
      expect(textOf(result)).toContain(NO_PDF_GUIDANCE);
      expect(textOf(result)).not.toContain("statement.pdf");
    }
  });

  it("the guidance says not to retry, keeps host attachments, and never asks to publish a private document", () => {
    expect(NO_PDF_GUIDANCE).toMatch(/Do not retry/);
    expect(NO_PDF_GUIDANCE).toMatch(/file only when the host supplied/);
    expect(NO_PDF_GUIDANCE).toMatch(/already at a public HTTPS link/);
    expect(NO_PDF_GUIDANCE).toMatch(/never ask the person to publish a private document/);
    expect(NO_PDF_GUIDANCE).toMatch(/local PDF Tools plugin/);
  });

  it("the instructions and input descriptions never tell the model to ask for a public link outright", () => {
    const ASK_FOR_LINK = /ask (the person|them) for a public/i;
    expect(INSTRUCTIONS).not.toMatch(ASK_FOR_LINK);
    expect(INSTRUCTIONS).toMatch(/Never ask them to publish a private document/);
    for (const files of [false, true]) {
      for (const tool of listTools({ files }).tools) {
        const url = tool.inputSchema.properties?.pdf_url?.description;
        if (url === undefined) continue;
        expect(url, tool.name).not.toMatch(ASK_FOR_LINK);
        expect(url, tool.name).toMatch(/never ask the person to publish a private document/);
      }
    }
  });
});
