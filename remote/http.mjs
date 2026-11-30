/**
 * Web-standard entry point for the remote stateless profile.
 *
 * `createMcpHandler` gives back a `fetch(Request) => Response` handler and
 * builds a fresh server per request, so nothing accumulates between calls and
 * a serverless deployment behaves exactly like the local listener below.
 *
 * Run locally:  node remote/http.mjs        (defaults to port 8787)
 */

import { createServer } from "node:http";
import { Readable } from "node:stream";

import { createMcpHandler } from "@modelcontextprotocol/server";

import { createRemoteServer } from "./server.mjs";
import { callToolIsolated, isolationMode } from "./isolated-tool.mjs";
import { trackRequest } from "./inflight.mjs";
import { fileStoreFromEnv } from "./file-store.mjs";
import { createFilesHandler } from "./files.mjs";
import { issuanceQuotaFromEnv } from "./files-quota.mjs";
import { withOidcToken } from "./oidc-context.mjs";
import { parseSealingKeys } from "./sealed.mjs";

/** The Files extension is off unless explicitly enabled with a store, its own sealing keys and an issuance quota. */
function filesFromEnv(env = process.env) {
  const store = fileStoreFromEnv(env);
  const keys = parseSealingKeys(env.PDF_TOOLS_FILES_SEALING_KEYS);
  const quota = issuanceQuotaFromEnv(env);
  return store && keys && quota ? createFilesHandler({ store, keys, quota }) : null;
}

export const MAX_REQUEST_BYTES = 34 * 1024 * 1024; // base64 inflates by about a third

/**
 * The SDK's own body ceiling. Since 2.1.0 it defaults to 4 MiB, which sits
 * just under a 3 MiB PDF once base64 and the JSON-RPC envelope are added, so
 * a document at the documented inline limit, or a little above it, was refused
 * with a bare 413 before resolveBytes could say "pass a URL instead". 4.5 MiB
 * leaves the host (Vercel, about 4.5 MB) as the outer limit and lets this
 * service give its own TOO_LARGE_INLINE answer for everything that reaches it.
 */
export const MAX_HANDLER_BODY_BYTES = 4.5 * 1024 * 1024;

/** Errors are reported without request content, per property P4 of the profile. */
function mcpHandler({ files }) {
  return createMcpHandler(({ era }) => createRemoteServer({ dispatchTool: callToolIsolated, era, files: files ? filesFromEnv() : null }), {
    maxRequestBodySize: MAX_HANDLER_BODY_BYTES,
    onerror: (error) => process.stderr.write(`mcp error: ${error?.name ?? "Error"}\n`),
  });
}

const handlers = { withFiles: mcpHandler({ files: true }), withoutFiles: mcpHandler({ files: false }) };

/**
 * The Files extension is off unless the route asks for it with `files: true`
 * and the environment configures it. Only the public /mcp asks (profile
 * decision 4), so a new caller that forgets the option gets no Files.
 */
export async function handleMcpFetch(request, { files = false } = {}) {
  const handler = files ? handlers.withFiles : handlers.withoutFiles;
  return withOidcToken(request, () => trackRequest(async () => withIsolationHeader(await handler.fetch(request))));
}

/**
 * Says which isolation this instance runs tool calls under ("process" or the
 * "thread" fallback), so the deploy gate can see a fallback without log access.
 */
export async function withIsolationHeader(response) {
  const mode = await isolationMode();
  try {
    response.headers.set("x-pdf-tools-isolation", mode);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("x-pdf-tools-isolation", mode);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

/** Node http request to a Web Request, with the body capped before it is read. */
async function toWebRequest(nodeRequest) {
  const url = new URL(nodeRequest.url, `http://${nodeRequest.headers.host ?? "localhost"}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeRequest.headers)) {
    if (Array.isArray(value)) value.forEach((entry) => headers.append(key, entry));
    else if (value !== undefined) headers.set(key, value);
  }
  const method = nodeRequest.method ?? "GET";
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of nodeRequest) {
    total += chunk.length;
    if (total > MAX_REQUEST_BYTES) {
      const error = new Error("REQUEST_TOO_LARGE");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return new Request(url, { method, headers, body: Buffer.concat(chunks) });
}

async function writeWebResponse(webResponse, nodeResponse) {
  nodeResponse.writeHead(webResponse.status, Object.fromEntries(webResponse.headers));
  if (!webResponse.body) {
    nodeResponse.end();
    return;
  }
  await new Promise((resolve, reject) => {
    Readable.fromWeb(webResponse.body).pipe(nodeResponse).on("finish", resolve).on("error", reject);
  });
}

const isEntrypoint = import.meta.url === `file://${process.argv[1]}`;
if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 8787);
  createServer(async (nodeRequest, nodeResponse) => {
    try {
      if (new URL(nodeRequest.url, "http://localhost").pathname !== "/mcp") {
        nodeResponse.writeHead(404, { "content-type": "application/json" });
        nodeResponse.end('{"error":"not found"}');
        return;
      }
      // The local listener stands in for the public /mcp, so it offers Files the same way.
      const webResponse = await handleMcpFetch(await toWebRequest(nodeRequest), { files: true });
      await writeWebResponse(webResponse, nodeResponse);
    } catch (error) {
      const status = error?.statusCode ?? 500;
      if (!nodeResponse.headersSent) nodeResponse.writeHead(status, { "content-type": "application/json" });
      nodeResponse.end(status === 413 ? '{"error":"request too large"}' : '{"error":"internal"}');
    }
  }).listen(port, "127.0.0.1", () => {
    process.stderr.write(`remote MCP on http://127.0.0.1:${port}/mcp\n`);
  });
}
