// A raw JSON-RPC stdio client for server/index.js that can answer MCP
// elicitation on both protocol eras. Tests script the person's answers.
import { spawn } from "node:child_process";
import path from "node:path";

export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSION = "2025-11-25";

export function startPdfToolsServer({ root, stateRoot, env = {} }) {
  const child = spawn(process.execPath, [path.join(root, "server", "index.js")], {
    cwd: root,
    env: {
      ...process.env,
      ALLOWED_DIRECTORIES: stateRoot,
      DEFAULT_DOWNLOAD_DIR: stateRoot,
      DEFAULT_PDF_DIR: stateRoot,
      DEFAULT_PROFILES_DIR: path.join(stateRoot, "profiles"),
      HOME: path.join(stateRoot, "home"),
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const stderr = [];
  const inbound = [];
  let onServerRequest = null;
  let buffer = "";
  let nextId = 1;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      inbound.push(message);
      if (message.method && message.id !== undefined) {
        // Server-to-client request (legacy-era elicitation).
        Promise.resolve(onServerRequest ? onServerRequest(message) : { error: { code: -32601, message: "no handler" } })
          .then(reply => send({ jsonrpc: "2.0", id: message.id, ...reply }));
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr.push(chunk); });

  function send(message) { child.stdin.write(`${JSON.stringify(message)}\n`); }
  function request(method, params, timeoutMs = 60_000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      pending.set(id, message => { clearTimeout(timer); resolve(message); });
      send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    });
  }

  return {
    child,
    stderr,
    inbound,
    send,
    request,
    setServerRequestHandler(handler) { onServerRequest = handler; },
    async close() {
      child.stdin.end();
      await new Promise(resolve => { if (child.exitCode !== null) resolve(); else child.once("exit", resolve); });
    },
  };
}

export function modernMeta(capabilities) {
  return {
    "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "pdf-tools-elicitation-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
}

// Calls a tool on the 2026-07-28 era. `answer(key, request, round)` plays the
// person: it returns the bare elicitation result for each embedded request.
// Every round's raw result is kept so tests can inspect what was asked.
export async function callModernTool(server, { name, args, capabilities, answer, maxRounds = 6, tamper }) {
  const rounds = [];
  let inputResponses;
  let requestState;
  for (let round = 0; round < maxRounds; round += 1) {
    const params = {
      name,
      arguments: args,
      _meta: modernMeta(capabilities),
      ...(inputResponses ? { inputResponses } : {}),
      ...(requestState !== undefined ? { requestState } : {}),
    };
    const message = await server.request("tools/call", tamper ? tamper(params, round) : params, 240_000);
    rounds.push(message);
    if (message.error) return { message, rounds };
    if (message.result?.resultType !== "input_required") return { result: message.result, rounds };
    inputResponses = {};
    for (const [key, request] of Object.entries(message.result.inputRequests ?? {})) {
      inputResponses[key] = await answer(key, request, round);
    }
    requestState = message.result.requestState;
  }
  throw new Error(`${name} still asked after ${maxRounds} rounds`);
}

export async function legacyInitialize(server, capabilities) {
  const response = await server.request("initialize", {
    protocolVersion: LEGACY_VERSION,
    capabilities,
    clientInfo: { name: "pdf-tools-elicitation-test", version: "1.0.0" },
  });
  if (response.error) throw new Error(JSON.stringify(response.error));
  server.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  return response.result;
}

export function resultText(result) {
  return (result?.content ?? []).filter(item => item.type === "text").map(item => item.text).join("\n");
}

// Plays the person on the private password page: open the launch link, trade
// the one-time code for the page capability, then submit the password.
export async function enterPasswordOnPage(link, password) {
  const url = new URL(link);
  const launch = url.hash.replace(/^#launch=/, "");
  const post = (route, body) => fetch(`${url.origin}${route}`, {
    method: "POST",
    headers: { Origin: url.origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const claimed = await post("/claim", { launch });
  if (claimed.status !== 200) return { claimStatus: claimed.status };
  const { token } = await claimed.json();
  const unlocked = await post("/unlock", { token, password });
  return { claimStatus: 200, unlockStatus: unlocked.status, body: await unlocked.json(), token };
}
