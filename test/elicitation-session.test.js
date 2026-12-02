import { describe, expect, it } from "vitest";
import {
  ELICITATION_STATE_TTL_MS,
  InputRequiredSignal,
  clientElicitationSupport,
  createElicitationSession,
  createElicitationStateCodec,
  describeClientCapabilities,
  digestToolCall,
} from "../server/elicitation.js";

const CAPS = "io.modelcontextprotocol/clientCapabilities";
const modernCtx = (capabilities, extra = {}) => ({
  mcpReq: { envelope: { [CAPS]: capabilities }, requestState: () => extra.requestState, inputResponses: extra.inputResponses },
});
const QUESTION = { message: "Proceed?", requestedSchema: { type: "object", properties: { confirm: { type: "boolean" } } } };

describe("client capability reading", () => {
  it("reads form and URL modes, treats a bare object as form only, and reads Tasks", () => {
    expect(clientElicitationSupport({ ctx: modernCtx({ elicitation: { form: {}, url: {} }, extensions: { "io.modelcontextprotocol/tasks": {} } }) }))
      .toEqual({ era: "modern", form: true, url: true, tasks: true });
    expect(clientElicitationSupport({ ctx: modernCtx({ elicitation: {} }) })).toMatchObject({ form: true, url: false });
    expect(clientElicitationSupport({ ctx: modernCtx({ elicitation: { url: {} } }) })).toMatchObject({ form: false, url: true });
    expect(clientElicitationSupport({ ctx: modernCtx({}) })).toMatchObject({ form: false, url: false, tasks: false });
    const legacy = clientElicitationSupport({ ctx: { mcpReq: {} }, server: { getClientCapabilities: () => ({ elicitation: { form: {} } }) } });
    expect(legacy).toEqual({ era: "legacy", form: true, url: false, tasks: false });
    expect(describeClientCapabilities(legacy)).toBe("era=legacy elicitation=form tasks=no");
  });
});

describe("request state", () => {
  it("rejects forged, foreign, stale and mismatched state", () => {
    let clock = 1_000_000;
    const codec = createElicitationStateCodec({ now: () => clock });
    const call = digestToolCall("fill_pdf", { a: 1 });
    const token = codec.mint({ call, answers: {} });
    expect(codec.verify(token, { callDigest: call })).toMatchObject({ call });
    expect(codec.verify(`${token}x`, { callDigest: call })).toBeUndefined();
    expect(codec.verify(token, { callDigest: digestToolCall("fill_pdf", { a: 2 }) })).toBeUndefined();
    expect(createElicitationStateCodec().verify(token, { callDigest: call })).toBeUndefined();
    clock += ELICITATION_STATE_TTL_MS + 1;
    expect(codec.verify(token, { callDigest: call })).toBeUndefined();
  });

  it("binds digests to argument values, not key order", () => {
    expect(digestToolCall("t", { a: 1, b: { c: 2, d: 3 } })).toBe(digestToolCall("t", { b: { d: 3, c: 2 }, a: 1 }));
    expect(digestToolCall("t", { a: 1 })).not.toBe(digestToolCall("u", { a: 1 }));
  });
});

describe("modern-era session", () => {
  it("returns an input_required result, then the answer with its bound data", async () => {
    const codec = createElicitationStateCodec();
    const args = { x: 1 };
    const first = createElicitationSession({ ctx: modernCtx({ elicitation: { form: {} } }), toolName: "t", args, codec });
    const signal = await first.ask("confirm", { ...QUESTION, bind: { file: "abc" } }).catch(error => error);
    expect(signal).toBeInstanceOf(InputRequiredSignal);
    expect(signal.result.resultType).toBe("input_required");
    expect(Object.keys(signal.result.inputRequests)).toEqual(["confirm"]);
    const retry = createElicitationSession({
      ctx: modernCtx({ elicitation: { form: {} } }, {
        requestState: signal.result.requestState,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } }, other: { action: "accept" } },
      }),
      toolName: "t", args, codec,
    });
    expect(await retry.ask("confirm", QUESTION)).toEqual({ action: "accept", content: { confirm: true }, bound: { file: "abc" } });
    // A response for a question that was never asked is ignored.
    expect(retry.answered("other")).toBeUndefined();
    // The same state cannot carry its answer twice.
    const replay = createElicitationSession({
      ctx: modernCtx({ elicitation: { form: {} } }, {
        requestState: signal.result.requestState,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      }),
      toolName: "t", args, codec,
    });
    await expect(replay.ask("confirm", QUESTION)).rejects.toBeInstanceOf(InputRequiredSignal);
  });

  it("ignores answers that arrive without valid state", async () => {
    const session = createElicitationSession({
      ctx: modernCtx({ elicitation: { form: {} } }, { inputResponses: { confirm: { action: "accept", content: { confirm: true } } } }),
      toolName: "t", args: {}, codec: createElicitationStateCodec(),
    });
    await expect(session.ask("confirm", QUESTION)).rejects.toBeInstanceOf(InputRequiredSignal);
  });

  it("answers unsupported for a mode the client did not declare", async () => {
    const session = createElicitationSession({ ctx: modernCtx({ elicitation: { form: {} } }), toolName: "t", args: {}, codec: createElicitationStateCodec() });
    expect(await session.ask("pw", { mode: "url", message: "m", url: "http://127.0.0.1:1/" })).toEqual({ action: "unsupported" });
  });
});

describe("legacy-era session", () => {
  const legacy = elicitInput => ({
    ctx: { mcpReq: { elicitInput } },
    server: { getClientCapabilities: () => ({ elicitation: { form: {}, url: {} } }) },
  });

  it("treats a timeout as cancel", async () => {
    const session = createElicitationSession({
      ...legacy(async () => { const error = new Error("Request timed out"); error.code = -32001; throw error; }),
      toolName: "t", args: {}, codec: createElicitationStateCodec(),
    });
    expect(await session.ask("confirm", QUESTION)).toEqual({ action: "cancel" });
  });

  it("treats any failure after sending as cancel: a client error or an answer that does not fit", async () => {
    for (const failure of [new Error("User rejected"), new Error("Elicitation response content does not match requested schema")]) {
      const session = createElicitationSession({
        ...legacy(async () => { throw failure; }), toolName: "t", args: {}, codec: createElicitationStateCodec(),
      });
      expect(await session.ask("confirm", QUESTION)).toEqual({ action: "cancel" });
    }
  });

  it("leaves the question unasked only when the SDK refuses to send it", async () => {
    const session = createElicitationSession({
      ...legacy(async () => { throw new Error("Client does not support form elicitation."); }),
      toolName: "t", args: {}, codec: createElicitationStateCodec(),
    });
    expect(await session.ask("confirm", QUESTION)).toEqual({ action: "unsupported" });
  });

  it("passes a fresh elicitationId for URL mode and reports acceptance", async () => {
    const seen = [];
    let accepted;
    const session = createElicitationSession({
      ...legacy(async params => { seen.push(params); return { action: "accept" }; }),
      toolName: "t", args: {}, codec: createElicitationStateCodec(),
    });
    const answer = await session.ask("pw", { mode: "url", message: "m", url: async () => "http://127.0.0.1:1/#launch=x", onUrlAccepted: id => { accepted = id; } });
    expect(answer).toEqual({ action: "accept" });
    expect(seen[0]).toMatchObject({ mode: "url", url: "http://127.0.0.1:1/#launch=x" });
    expect(seen[0].elicitationId).toMatch(/^[0-9a-f]{32}$/);
    expect(accepted).toBe(seen[0].elicitationId);
  });
});
