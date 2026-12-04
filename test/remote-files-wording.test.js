import { readFileSync } from "node:fs";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { mintApiKey } from "../remote/connect-auth.mjs";
import { createMemoryFileStore } from "../remote/file-store.mjs";
import { createFilesHandler } from "../remote/files.mjs";
import { handleMcpFetch } from "../remote/http.mjs";
import { parseSealingKeys } from "../remote/sealed.mjs";
import { createRemoteServer, FILES_RETENTION, INSTRUCTIONS } from "../remote/server.mjs";

// While the Files extension is on, uploaded files and download copies are held
// for up to 2 hours (F1, docs/REMOTE_FILES_PROFILE_2026-11-25.md). Nothing the
// server serves may then say that nothing is stored. Files is offered on the
// public /mcp only, never on the app-key route /mcp/connect (decision 4).

const MODERN = "2026-07-28";
const NOTHING_STORED = /nothing is stored|nothing is kept|stores? nothing|keeps nothing|nothing kept|without storing|not stored on the server/i;
const F1 = "held up to 2 hours for transfer, then deleted automatically";

function client(fetchImpl, url = "http://localhost/mcp", headers = {}) {
  let id = 0;
  return async (method) => {
    const body = { jsonrpc: "2.0", id: ++id, method, params: { _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "synthetic-wording-test", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/files": { upload: {}, download: {} } } },
    } } };
    const response = await fetchImpl(new Request(url, { method: "POST", body: JSON.stringify(body), headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MODERN, "mcp-method": method, ...headers,
    } }));
    const raw = await response.text();
    expect(response.status, raw.slice(0, 200)).toBe(200);
    return JSON.parse(raw.startsWith("{") ? raw : raw.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join(""));
  };
}

function server({ files }) {
  const handler = createMcpHandler(({ era }) => createRemoteServer({ era, files: files ? createFilesHandler({ store: createMemoryFileStore(), keys: parseSealingKeys(`w1:${"b2".repeat(32)}`) }) : null }));
  return client(request => handler.fetch(request));
}

const advertised = discover => discover.result.capabilities.extensions?.["io.modelcontextprotocol/files"];

describe("what the server says about storage", () => {
  it("with Files on: the F1 statement, and never that nothing is stored", async () => {
    const rpc = server({ files: true });
    const discover = await rpc("server/discover");
    expect(advertised(discover)).toEqual({ upload: {} });
    expect(discover.result.instructions).toContain(FILES_RETENTION);
    expect(discover.result.instructions).not.toMatch(NOTHING_STORED);
    const tools = (await rpc("tools/list")).result.tools;
    for (const tool of tools) expect(tool.description, tool.name).not.toMatch(NOTHING_STORED);
    for (const name of ["fill_form", "get_pdf_info"]) expect(tools.find(tool => tool.name === name).description, name).toContain(FILES_RETENTION);
    expect(FILES_RETENTION).toContain(F1);
  });

  it("with Files off: unchanged", async () => {
    const rpc = server({ files: false });
    const discover = await rpc("server/discover");
    expect(advertised(discover)).toBeUndefined();
    expect(discover.result.instructions).toBe(INSTRUCTIONS);
    const tools = (await rpc("tools/list")).result.tools;
    expect(tools.find(tool => tool.name === "fill_form").description).toContain("Nothing is stored on the server.");
    expect(tools.find(tool => tool.name === "get_pdf_info").description).toContain("Runs remotely without storing the PDF.");
  });

  it("the hosted skill, the landing page and remote-mcp.md hold in both states", () => {
    for (const path of ["../remote/skills/pdf-tools-hosted/SKILL.md", "../public/index.html"]) {
      const text = readFileSync(new URL(path, import.meta.url), "utf8");
      expect(text, path).toContain(F1);
      expect(text, path).not.toMatch(NOTHING_STORED);
    }
    expect(readFileSync(new URL("../remote-mcp.md", import.meta.url), "utf8")).toContain(F1);
  });

  it("remote-mcp.md describes file transfers as available and never says the public endpoint keeps nothing", () => {
    const page = readFileSync(new URL("../remote-mcp.md", import.meta.url), "utf8");
    const start = page.indexOf("## File transfers"), end = page.indexOf("## What this service does not do");
    expect(start, "the File transfers section comes before What this service does not do").toBeGreaterThan(-1);
    expect(end, "the File transfers section comes before What this service does not do").toBeGreaterThan(start);
    const files = page.slice(start, end);
    expect(files).toContain(F1);
    expect(files).not.toMatch(/not yet enabled|will be held up to|once the service offers/i);
    const remoteRow = page.split("\n").find(line => line.startsWith("| **Remote MCP**"));
    expect(remoteRow).toContain("held up to 2 hours");
    expect(remoteRow).not.toMatch(/\| Nothing \|$/);
    // The signing section describes a separate surface without file transfers, so it may say it stores nothing.
    const publicPart = page.slice(0, page.indexOf("## Signing with Lumin"));
    expect(publicPart).not.toMatch(NOTHING_STORED);
  });
});

describe("the app-key route /mcp/connect", () => {
  const FILES_ENV = {
    PDF_TOOLS_FILES_ENABLED: "1",
    PDF_TOOLS_FILES_ORIGIN: "https://files.example.test",
    PDF_TOOLS_FILES_QUOTA_RULES: "files-upload-ip:ip",
    PDF_TOOLS_FILES_SEALING_KEYS: `w2:${"c3".repeat(32)}`,
    CRON_SECRET: "synthetic-cron-secret",
    S3_BUCKET_NAME: "synthetic-bucket",
    AWS_REGION: "us-east-1",
    AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/synthetic",
  };
  const stubFilesEnv = () => { for (const [name, value] of Object.entries(FILES_ENV)) vi.stubEnv(name, value); };
  afterEach(() => vi.unstubAllEnvs());

  it("never offers Files, with a configuration under which /mcp does", async () => {
    stubFilesEnv();
    const { POST: publicPost } = await import("../api/mcp.js");
    expect(advertised(await client(publicPost)("server/discover"))).toEqual({ upload: {} });
    expect(advertised(await client(handleMcpFetch)("server/discover")), "a caller that does not ask gets no Files").toBeUndefined();

    const secret = "d".repeat(64);
    vi.stubEnv("PDF_TOOLS_CONNECT_SIGNING_SECRET", secret);
    const { apiKey } = mintApiKey(secret, Math.floor(Date.now() / 1000));
    const { POST } = await import("../api/mcp-connect.js");
    const rpc = client(POST, "https://mcp.opendocuments.ai/mcp/connect", { authorization: `Bearer ${apiKey}` });
    const discover = await rpc("server/discover");
    expect(advertised(discover)).toBeUndefined();
    expect(discover.result.instructions).toBe(INSTRUCTIONS);
    const tools = (await rpc("tools/list")).result.tools;
    expect(tools.some(tool => tool.inputSchema.properties.upload)).toBe(false);
  });
});
