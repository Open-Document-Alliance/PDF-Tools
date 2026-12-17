// Claude refuses to render an MCP App whose _meta.ui.domain is not the SHA-256-derived
// "<first 32 hex of sha256(connector URL)>.claudemcpcontent.com" for the exact connector URL
// (claude.com/docs/connectors/building/mcp-apps). A plain origin such as
// "https://mcp.opendocuments.ai" broke the output card in Claude from 2026-10-06 to 2026-12-17,
// so no hosted resource may carry any other value. Absent is fine: the host picks the sandbox.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { handleMcpFetch } from "../remote/http.mjs";
import { outputResource } from "../remote/output-card.mjs";

const REMOTE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "remote");
const CLAUDE_DOMAIN = /^[0-9a-f]{32}\.claudemcpcontent\.com$/;
const acceptable = domain => domain === undefined || CLAUDE_DOMAIN.test(domain);

async function rpc(method, params) {
  const response = await handleMcpFetch(new Request("http://localhost/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  const raw = await response.text();
  const envelope = response.headers.get("content-type")?.includes("text/event-stream")
    ? raw.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))).find(message => message.id === 1)
    : JSON.parse(raw);
  return envelope.result;
}

describe("MCP Apps ui.domain", () => {
  it("is absent or Claude-format on every resource the hosted connector serves", async () => {
    expect(acceptable(outputResource().contents[0]._meta?.ui?.domain)).toBe(true);
    const { resources } = await rpc("resources/list", {});
    expect(resources.length).toBeGreaterThan(0);
    for (const { uri } of resources) {
      for (const content of (await rpc("resources/read", { uri })).contents) {
        expect({ uri, domain: content._meta?.ui?.domain, ok: acceptable(content._meta?.ui?.domain) }).toMatchObject({ ok: true });
      }
    }
  });

  it("is never declared with a non-Claude value anywhere in the hosted source", () => {
    const offenders = [];
    for (const file of fs.readdirSync(REMOTE, { recursive: true }).filter(name => /\.(m?js)$/.test(name))) {
      const source = fs.readFileSync(path.join(REMOTE, file), "utf8");
      for (const match of source.matchAll(/\bui\s*:\s*\{[^}]*?\bdomain\s*:\s*(["'`])([^"'`]*)\1/g)) {
        if (!CLAUDE_DOMAIN.test(match[2])) offenders.push(`${file}: ${match[2]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("would catch the value that broke the card", () => {
    expect(acceptable("https://mcp.opendocuments.ai")).toBe(false);
    expect(acceptable("mcp.opendocuments.ai")).toBe(false);
    expect(acceptable("ca199cf5d611d70ada616affbda76227.claudemcpcontent.com")).toBe(true);
  });
});
