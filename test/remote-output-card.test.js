import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { webcrypto, createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { installOutputCard, outputResource, OUTPUT_RESOURCE_URI, OUTPUT_TOOL_NAMES } from "../remote/output-card.mjs";
import { listTools, callTool } from "../remote/server.mjs";
import { PDFDocument } from "pdf-lib";

function card() {
  const listeners = {};
  const posted = [];
  const revoked = [];
  const clicks = {};
  const elements = Object.fromEntries(["status", "download", "identity"].map(id => [id, { textContent: "", hidden: true, removeAttribute(name) { delete this[name]; },
    addEventListener(name, callback) { clicks[`${id}:${name}`] = callback; } }]));
  const parent = { postMessage: message => posted.push(message) };
  const window = { parent, addEventListener: (name, callback) => { listeners[name] = callback; } };
  const context = vm.createContext({ window, document: { getElementById: id => elements[id], documentElement: { scrollWidth: 400, scrollHeight: 180 } },
    URL: { createObjectURL: () => "blob:verified-output", revokeObjectURL: url => revoked.push(url) }, Blob,
    crypto: webcrypto, atob: value => Buffer.from(value, "base64").toString("binary"), Uint8Array,
  });
  vm.runInContext(`(${installOutputCard.toString()})()`, context);
  const message = data => listeners.message({ source: parent, data: { jsonrpc: "2.0", ...data } });
  const click = () => { const event = { prevented: false, preventDefault() { this.prevented = true; } }; clicks["download:click"](event); return event; };
  return { elements, posted, revoked, message, listeners, parent, click };
}
const downloads = view => view.posted.filter(message => message.method === "ui/download-file");
async function ready(hostCapabilities) {
  const view = card();
  view.message({ id: "pdf-tools-initialize", result: { protocolVersion: "2026-01-26", hostCapabilities } });
  const data = await result();
  view.message({ method: "ui/notifications/tool-result", params: data }); await settled();
  expect(view.elements.download.hidden).toBe(false);
  return { view, data };
}
async function result() {
  const document = await PDFDocument.create(); document.addPage();
  const bytes = Buffer.from(await document.save());
  return { structuredContent: { pdf_base64: bytes.toString("base64"), output: { size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } } };
}
async function settled() { await new Promise(resolve => setTimeout(resolve, 20)); }

describe("bounded PDF output card", () => {
  it("registers a self-contained MCP Apps resource with no network connection", () => {
    const resource = outputResource().contents[0];
    expect(resource.uri).toBe(OUTPUT_RESOURCE_URI);
    expect(resource.mimeType).toBe("text/html;profile=mcp-app");
    expect(resource._meta.ui.csp.connectDomains).toEqual([]);
    // Claude refuses an app whose ui.domain is not the hash of the exact connector URL; the card needs none.
    expect(resource._meta.ui).not.toHaveProperty("domain");
    expect(resource._meta["openai/widgetDomain"]).toBe("https://mcp.opendocuments.ai");
    expect(resource.text).not.toMatch(/<script[^>]+src=|localStorage|innerHTML|fetch\(/);
    for (const tool of listTools().tools) expect(tool._meta.ui?.resourceUri).toBe(OUTPUT_TOOL_NAMES.has(tool.name) ? OUTPUT_RESOURCE_URI : undefined);
  });
  it("waits for the host handshake, verifies bytes and offers a real blob download", async () => {
    const view = card();
    expect(view.posted[0].method).toBe("ui/initialize");
    view.message({ method: "ui/notifications/tool-result", params: await result() });
    expect(view.elements.download.hidden).toBe(true);
    view.message({ id: "pdf-tools-initialize", result: { protocolVersion: "2026-01-26" } });
    await settled();
    expect(view.posted[1].method).toBe("ui/notifications/initialized");
    expect(view.elements.download.href).toBe("blob:verified-output");
    expect(view.elements.download.download).toBe("pdf-tools-copy.pdf");
    expect(view.elements.download.hidden).toBe(false);
    expect(view.elements.identity.textContent).toContain("SHA-256");
  });
  it.each(["hash", "size", "bytes"])("withholds the download when %s is substituted", async drift => {
    const view = card(); view.message({ id: "pdf-tools-initialize", result: {} });
    const data = await result();
    if (drift === "hash") data.structuredContent.output.sha256 = "f".repeat(64);
    if (drift === "size") data.structuredContent.output.size_bytes++;
    if (drift === "bytes") data.structuredContent.pdf_base64 = "SGVsbG8=";
    view.message({ method: "ui/notifications/tool-result", params: data }); await settled();
    expect(view.elements.download.hidden).toBe(true);
    expect(view.elements.status.textContent).toMatch(/could not be verified/);
  });
  it("revokes bytes on cancellation and does not accept another window's messages", async () => {
    const view = card(); view.message({ id: "pdf-tools-initialize", result: {} });
    view.listeners.message({ source: {}, data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: await result() } });
    await settled(); expect(view.elements.download.hidden).toBe(true);
    view.message({ method: "ui/notifications/tool-result", params: await result() }); await settled();
    view.message({ method: "ui/notifications/tool-cancelled" });
    expect(view.revoked).toEqual(["blob:verified-output"]);
    expect(view.elements.download.hidden).toBe(true);
  });
  it.each(["cancel", "teardown", "pagehide", "initialize-error"])("does not resurrect a pre-init result after %s", async ending => {
    const view = card();
    view.message({ method: "ui/notifications/tool-result", params: await result() });
    if (ending === "cancel") view.message({ method: "ui/notifications/tool-cancelled" });
    if (ending === "teardown") view.message({ id: "teardown", method: "ui/resource-teardown" });
    if (ending === "pagehide") view.listeners.pagehide();
    if (ending === "initialize-error") view.message({ id: "pdf-tools-initialize", error: { code: -1 } });
    view.message({ id: "pdf-tools-initialize", result: {} }); await settled();
    expect(view.elements.download.hidden).toBe(true);
    expect(view.elements.download.href).toBeUndefined();
  });
  it("binds every actual returned PDF's digest for the output card", async () => {
    const original = await result();
    const output = await callTool("rotate_pdf_pages", { pdf_base64: original.structuredContent.pdf_base64, page_numbers: [1], rotation: 90 });
    expect(output.isError).toBeFalsy();
    const bytes = Buffer.from(output.structuredContent.pdf_base64, "base64");
    expect(output.structuredContent.output).toMatchObject({ sha256: createHash("sha256").update(bytes).digest("hex"), size_bytes: bytes.length });
  });
  it("keeps bytes out of model-visible output in download mode and renders widget metadata", async () => {
    const original = await result();
    const output = await callTool("rotate_pdf_pages", { pdf_base64: original.structuredContent.pdf_base64, page_numbers: [1], rotation: 90, output_mode: "download" });
    expect(output.structuredContent.pdf_base64).toBeUndefined();
    expect(output._meta.pdf_file.pdf_base64).toBeTypeOf("string");
    const view = card(); view.message({ id: "pdf-tools-initialize", result: {} });
    view.message({ method: "ui/notifications/tool-result", params: output }); await settled();
    expect(view.elements.download.hidden).toBe(false);
  });
  // Claude runs the card in a frame sandboxed "allow-scripts allow-forms" (no allow-downloads), where an
  // <a download> click starts nothing and reports nothing (claude.com/docs/connectors/building/mcp-apps/download-files).
  it("downloads through the host's ui/download-file when the host offers it", async () => {
    const { view, data } = await ready({ downloadFile: {} });
    const event = view.click();
    expect(event.prevented).toBe(true);
    const [request] = downloads(view);
    expect(request.params).toEqual({ contents: [{ type: "resource", resource: { uri: "file:///pdf-tools-copy.pdf", mimeType: "application/pdf", blob: data.structuredContent.pdf_base64 } }] });
    expect(request.id).toMatch(/^pdf-tools-download-\d+$/);
    expect(view.elements.status.textContent).toMatch(/Confirm the download/);
    view.message({ id: request.id, result: { isError: false } });
    expect(view.elements.status.textContent).toBe("Download started. Check your downloads.");
  });
  it.each([
    [{ result: { isError: true } }, "The download did not finish. Nothing was saved. Select Download PDF copy to try again."],
    [{ error: { code: -32603, message: "Internal error" } }, "The download did not start: this host refused the request. Nothing was saved."],
    [{}, "The host did not confirm the download. If nothing appears in your browser's downloads, select Download PDF copy to try again."],
  ])("reports a host answer that is not a started download plainly and allows a retry (%j)", async (answer, text) => {
    const { view } = await ready({ downloadFile: {} });
    view.click();
    view.message({ id: downloads(view)[0].id, ...answer });
    expect(view.elements.status.textContent).toBe(text);
    view.click();
    expect(downloads(view)).toHaveLength(2);
  });
  it("falls back to the blob link after the host answers that it does not offer the method (-32601)", async () => {
    const { view } = await ready({ downloadFile: {} });
    view.click();
    view.message({ id: downloads(view)[0].id, error: { code: -32601, message: "Method not found" } });
    expect(view.elements.status.textContent).toBe("The download did not start: this host refused the request. Nothing was saved.");
    expect(view.click().prevented).toBe(false);
    expect(downloads(view)).toHaveLength(1);
    expect(view.elements.status.textContent).toBe("If no download started, this host does not allow downloads from this card.");
  });
  it("sends one host request at a time and does not apply an earlier copy's answer to the newer copy", async () => {
    const { view } = await ready({ downloadFile: {} });
    view.click(); view.click();
    expect(downloads(view)).toHaveLength(1);
    expect(view.elements.status.textContent).toMatch(/Confirm the download/);
    view.message({ method: "ui/notifications/tool-result", params: await result() }); await settled();
    expect(view.click().prevented).toBe(true);
    expect(downloads(view)).toHaveLength(1);
    expect(view.elements.status.textContent).toBe("A download for an earlier copy is still waiting in your host's dialog. Close it, then try again.");
    view.message({ id: downloads(view)[0].id, result: { isError: true } });
    expect(view.elements.status.textContent).toBe("The earlier download request has closed. Select Download PDF copy to download this copy.");
    view.click();
    expect(downloads(view)).toHaveLength(2);
  });
  it("says when the earlier copy was saved while a newer copy was ready", async () => {
    const { view } = await ready({ downloadFile: {} });
    view.click();
    view.message({ method: "ui/notifications/tool-result", params: await result() }); await settled();
    view.message({ id: downloads(view)[0].id, result: { isError: false } });
    expect(view.elements.status.textContent).toBe("The earlier copy was downloaded. Select Download PDF copy to download this copy.");
  });
  it("ignores an answer from another window", async () => {
    const { view } = await ready({ downloadFile: {} });
    view.click();
    view.listeners.message({ source: {}, data: { jsonrpc: "2.0", id: downloads(view)[0].id, result: { isError: false } } });
    expect(view.elements.status.textContent).toMatch(/Confirm the download/);
  });
  it("sends nothing to the host after teardown", async () => {
    const { view } = await ready({ downloadFile: {} });
    view.message({ id: "teardown", method: "ui/resource-teardown" });
    expect(view.click().prevented).toBe(true);
    expect(downloads(view)).toHaveLength(0);
  });
  it.each(["teardown", "pagehide"])("ignores a host answer that arrives after %s", async ending => {
    const { view } = await ready({ downloadFile: {} });
    view.click();
    if (ending === "teardown") view.message({ id: "teardown", method: "ui/resource-teardown" }); else view.listeners.pagehide();
    const before = view.elements.status.textContent;
    view.message({ id: downloads(view)[0].id, result: { isError: false } });
    expect(view.elements.status.textContent).toBe(before);
  });
  it.each([undefined, {}, { openLinks: {} }])("falls back to the blob link and says what to look for when the host offers no download (%j)", async hostCapabilities => {
    const { view } = await ready(hostCapabilities);
    const event = view.click();
    expect(event.prevented).toBe(false);
    expect(downloads(view)).toHaveLength(0);
    expect(view.elements.download.href).toBe("blob:verified-output");
    expect(view.elements.status.textContent).toBe("If no download started, this host does not allow downloads from this card.");
  });
  it("never relies only on <a download>: every hosted card that offers one also uses the host download method", async () => {
    const REMOTE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "remote");
    const offersLink = text => /\.download\s*=|<a\b[^>]*\bdownload\b/.test(text);
    const usesHost = text => /method:\s*"ui\/download-file"/.test(text) && /hostCapabilities\?*\.downloadFile/.test(text);
    const sources = fs.readdirSync(REMOTE).filter(name => name.endsWith(".mjs")).map(name => [name, fs.readFileSync(path.join(REMOTE, name), "utf8")]);
    const linked = sources.filter(([, text]) => offersLink(text));
    expect(linked.map(([name]) => name)).toContain("output-card.mjs");
    for (const [name, text] of linked) expect({ name, usesHost: usesHost(text) }).toEqual({ name, usesHost: true });
    expect(usesHost(outputResource().contents[0].text)).toBe(true);
  });
  it("rejects an unsupported handoff mode", async () => {
    expect((await callTool("rotate_pdf_pages", { output_mode: "store-forever" })).content[0].text).toMatch(/^INVALID_OUTPUT_MODE/);
  });
});
