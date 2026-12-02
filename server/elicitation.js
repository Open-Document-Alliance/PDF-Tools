// Human confirmation through MCP elicitation, for clients that declare it.
//
// Every caller keeps today's behaviour as the fallback: when the client does
// not declare the mode a question needs, ask() answers { action: "unsupported" }
// and the tool proceeds exactly as before. A decline, a cancel, a timeout or an
// error all mean "no": nothing is signed, replaced or unlocked on their account.
//
// Two protocol eras are served:
// - 2026-07-28 (modern): elicitation rides a multi-round-trip result. The first
//   call returns `input_required`; the client asks the person and retries the
//   same call with `inputResponses` and the `requestState` minted here. The
//   state is HMAC-bound to this process, the tool, its exact arguments and the
//   question asked, so an answer cannot be replayed onto different arguments
//   or a question that was never put to the person.
// - 2025-era (legacy): the server sends `elicitation/create` and waits.
//
// No secret ever passes through here. URL-mode questions carry a link to the
// local password page; the password itself is typed into that page.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { inputRequired } from "@modelcontextprotocol/server";

const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const ELICITATION_STATE_TTL_MS = 15 * 60_000;
export const LEGACY_ELICITATION_TIMEOUT_MS = 10 * 60_000;
const STATE_VERSION = 1;

// Thrown by ask() on the modern era when the question has not been answered
// yet. The tools/call dispatcher turns it into the `input_required` result.
export class InputRequiredSignal extends Error {
  constructor(result) {
    super("input_required");
    this.name = "InputRequiredSignal";
    this.result = result;
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function digestToolCall(toolName, args) {
  return createHash("sha256").update(canonicalJson({ tool: toolName, args: args ?? {} })).digest("hex");
}

// What this request's client declared. A bare `elicitation: {}` means form
// mode only (spec, 2025-06-18 onward).
//
// The era is the session's, as the SDK pinned it when it built the server
// (serveStdio, buildPdfToolsServer({ era })): a 2025 session answers from what
// its initialize declared and ignores any envelope key a request carries, and
// a 2026-07-28 request answers from its own envelope only. Without a session
// era (direct callers), a request counts as modern when it carries one.
export function clientElicitationSupport({ ctx, server, era } = {}) {
  const envelope = ctx?.mcpReq?.envelope;
  const modern = era === "modern" || era === "legacy"
    ? era === "modern"
    : Boolean(envelope && envelope[CLIENT_CAPABILITIES_KEY]);
  let declared;
  if (modern) declared = envelope?.[CLIENT_CAPABILITIES_KEY];
  else {
    try { declared = server?.getClientCapabilities?.(); } catch { declared = undefined; }
  }
  const elicitation = declared?.elicitation;
  const hasElicitation = Boolean(elicitation && typeof elicitation === "object" && !Array.isArray(elicitation));
  const bare = hasElicitation && Object.keys(elicitation).length === 0;
  return {
    era: modern ? "modern" : "legacy",
    form: hasElicitation && (bare || Boolean(elicitation.form)),
    url: hasElicitation && Boolean(elicitation.url),
    // The 2026-07-28 Tasks extension only. The 2025-11-25 core `tasks`
    // capability is a different protocol and never gets a task here.
    tasks: Boolean(declared?.extensions && Object.hasOwn(declared.extensions, TASKS_EXTENSION)),
  };
}

export function describeClientCapabilities(support) {
  const modes = [support.form && "form", support.url && "url"].filter(Boolean);
  return `era=${support.era} elicitation=${modes.length ? modes.join(",") : "none"} tasks=${support.tasks ? "yes" : "no"}`;
}

export function createElicitationStateCodec({ secret = randomBytes(32), now = Date.now } = {}) {
  const sign = body => createHmac("sha256", secret).update(body).digest("base64url");
  const spent = new Map();
  return {
    // A state carries answers once: a client that resends a finished round
    // is asked again rather than repeating the action.
    consume(token) {
      const time = now();
      for (const [key, expires] of spent) if (expires <= time) spent.delete(key);
      if (spent.has(token)) return false;
      if (spent.size >= 4096) spent.delete(spent.keys().next().value);
      spent.set(token, time + ELICITATION_STATE_TTL_MS + 60_000);
      return true;
    },
    mint(payload) {
      const body = Buffer.from(JSON.stringify({ v: STATE_VERSION, iat: now(), ...payload })).toString("base64url");
      return `${body}.${sign(body)}`;
    },
    // Returns the payload, or undefined for anything forged, foreign, stale
    // or malformed. Callers treat undefined as "nothing was answered".
    verify(token, { callDigest }) {
      if (typeof token !== "string" || token.length > 16_384) return undefined;
      const [body, mac, extra] = token.split(".");
      if (!body || !mac || extra !== undefined) return undefined;
      const expected = Buffer.from(sign(body));
      const actual = Buffer.from(mac);
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
      let payload;
      try { payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return undefined; }
      if (!payload || payload.v !== STATE_VERSION || payload.call !== callDigest) return undefined;
      if (!Number.isFinite(payload.iat) || now() - payload.iat > ELICITATION_STATE_TTL_MS || payload.iat > now() + 60_000) return undefined;
      return payload;
    },
  };
}

function elicitAnswer(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (!["accept", "decline", "cancel"].includes(value.action)) return undefined;
  const content = value.content && typeof value.content === "object" && !Array.isArray(value.content)
    ? value.content : undefined;
  return { action: value.action, ...(content ? { content } : {}) };
}

// One session per tools/call. ask(key, question) returns the person's answer
// as { action: "accept" | "decline" | "cancel" | "unsupported", content?, bound? }.
// `bound` is server data captured when the question was put (for example the
// identity of the file the person was asked about); it comes back with the
// answer, integrity-protected, and never from the client.
export function createElicitationSession({ ctx, server, toolName, args, codec, support: given }) {
  const support = given ?? clientElicitationSupport({ ctx, server });
  const callDigest = digestToolCall(toolName, args);
  const answers = new Map();
  let state;
  if (support.era === "modern" && ctx?.mcpReq) {
    let raw;
    try { raw = ctx.mcpReq.requestState?.(); } catch { raw = undefined; }
    state = raw === undefined ? undefined : codec.verify(raw, { callDigest });
    if (state && !codec.consume(raw)) state = undefined;
    if (state) {
      for (const [key, answer] of Object.entries(state.answers ?? {})) answers.set(key, answer);
      // Only the question this state says was asked may be answered now.
      const pending = state.pending;
      const reply = pending ? elicitAnswer(ctx.mcpReq.inputResponses?.[pending.key]) : undefined;
      if (pending && reply) answers.set(pending.key, { ...reply, ...(pending.bound !== undefined ? { bound: pending.bound } : {}) });
    }
  }

  return {
    support,
    answered(key) { return answers.get(key); },
    async ask(key, question) {
      const mode = question.mode ?? "form";
      if (mode === "url" ? !support.url : !support.form) return { action: "unsupported" };
      if (answers.has(key)) return answers.get(key);
      const bound = typeof question.bind === "function" ? await question.bind() : question.bind;
      const url = mode === "url" ? (typeof question.url === "function" ? await question.url() : question.url) : undefined;
      if (support.era === "modern") {
        const request = mode === "url"
          ? inputRequired.elicitUrl({ message: question.message, url })
          : inputRequired.elicit({ message: question.message, requestedSchema: question.requestedSchema });
        throw new InputRequiredSignal(inputRequired({
          inputRequests: { [key]: request },
          requestState: codec.mint({
            call: callDigest,
            answers: Object.fromEntries(answers),
            pending: { key, ...(bound !== undefined ? { bound } : {}) },
          }),
        }));
      }
      let reply;
      try {
        const params = mode === "url"
          ? { mode: "url", message: question.message, url, elicitationId: randomBytes(16).toString("hex") }
          : { mode: "form", message: question.message, requestedSchema: question.requestedSchema };
        reply = elicitAnswer(await ctx.mcpReq.elicitInput(params, { timeout: question.timeoutMs ?? LEGACY_ELICITATION_TIMEOUT_MS }));
        if (mode === "url" && reply?.action === "accept") question.onUrlAccepted?.(params.elicitationId);
      } catch (error) {
        // Only the SDK's own refusal to send (the client never declared this
        // mode) leaves the question unasked. Once the question may have reached
        // the client, every failure is a "no": a timeout, a client error, or an
        // answer that does not fit the form.
        if (/^Client does not support/.test(String(error?.message ?? ""))) return { action: "unsupported" };
        reply = undefined;
      }
      const answer = { ...(reply ?? { action: "cancel" }), ...(bound !== undefined ? { bound } : {}) };
      answers.set(key, answer);
      return answer;
    },
  };
}
