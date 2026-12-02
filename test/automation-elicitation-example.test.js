// The documented operator hook (docs/examples/pdf-tools-elicitation.mjs)
// answers only what its settings allow.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerPdfToolsQuestion } from "../docs/examples/pdf-tools-elicitation.mjs";
import { callModernTool, modernMeta, startPdfToolsServer } from "./helpers/elicitation-stdio-client.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = path.join(ROOT, "docs/examples/pdf-tools-elicitation.mjs");
const BOTH = { elicitation: { form: {}, url: {} } };
const confirm = title => ({ type: "object", properties: { confirm: { type: "boolean", title, default: false } }, required: ["confirm"] });
let dir;
let other;

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-hook-sign-")));
  other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-hook-other-")));
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); await fs.rm(other, { recursive: true, force: true }); });

const signature = (document, saved = "jane-example", shown = "Jane Q. Example") => ({
  serverName: "pdf-tools", mode: "form", requestedSchema: confirm("Yes, apply this signature"),
  message: `Apply the signature saved as ${JSON.stringify(saved)}, shown as ${JSON.stringify(shown)}, to ${JSON.stringify(document)}, page 1, with its top-left corner 100 pt from the left and 600 pt from the top (150 by 36 pt)? The signed copy is saved as ${JSON.stringify(`${document}.signed.pdf`)}.`,
});

describe("operator elicitation example", () => {
  const env = () => ({ PDF_TOOLS_HOOK_SIGN_DIR: dir, PDF_TOOLS_HOOK_SIGNATURE: "jane-example" });

  it("signs only inside the folder, as the signer, with both settings present", () => {
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf")), env())).toEqual({ action: "accept", content: { confirm: true } });
    expect(answerPdfToolsQuestion(signature(path.join(other, "nda.pdf")), env())).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "sub", "nda.pdf")), env())).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf"), "someone-else"), env())).toBeNull();
    // The signed copy must stay in the folder too.
    const elsewhere = signature(path.join(dir, "nda.pdf"));
    elsewhere.message = elsewhere.message.replace(JSON.stringify(`${path.join(dir, "nda.pdf")}.signed.pdf`), JSON.stringify(path.join(other, "signed.pdf")));
    expect(answerPdfToolsQuestion(elsewhere, env())).toBeNull();
    // The display name is the agent's to choose, so it never decides.
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf"), "mallory", "jane-example"), env())).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf")), { PDF_TOOLS_HOOK_SIGN_DIR: dir })).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf")), {})).toBeNull();
    expect(answerPdfToolsQuestion({ ...signature(path.join(dir, "nda.pdf")), serverName: "other" }, env())).toBeNull();
  });

  it("cannot be steered by a display name that imitates the rest of the question", () => {
    // Shown quoted, a display name stays one string in its own place.
    const forged = `x", to ${JSON.stringify(path.join(dir, "nda.pdf"))}, page 1, with its top-left corner`;
    expect(answerPdfToolsQuestion(signature(path.join(other, "nda.pdf"), "jane-example", forged), env())).toBeNull();
    const closingQuote = `Jane Q. Example", to "${path.join(dir, "nda.pdf")}`;
    expect(answerPdfToolsQuestion(signature(path.join(other, "nda.pdf"), "jane-example", closingQuote), env())).toBeNull();
    // Older or unquoted wording is not answered at all.
    const unquoted = { ...signature(path.join(dir, "nda.pdf")), message: `Apply the signature of Jane Q. Example to ${path.join(dir, "nda.pdf")}, page 1, with its top-left corner 100 pt from the left` };
    expect(answerPdfToolsQuestion(unquoted, env())).toBeNull();
  });

  it("never answers the question that replaces a saved signature", () => {
    const replace = { serverName: "pdf-tools", mode: "form", message: 'Replace the saved signature "jane-example"?', requestedSchema: confirm("Yes, replace this saved signature") };
    expect(answerPdfToolsQuestion(replace, { ...env(), PDF_TOOLS_HOOK_EXISTING_OUTPUT: "replace", PDF_TOOLS_HOOK_PREPARE_PACKETS: "1" })).toBeNull();
  });

  it("answers the questions the server really asks, within its settings", { timeout: 120_000 }, async () => {
    const stateRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-hook-live-")));
    await fs.mkdir(path.join(stateRoot, "profiles"), { mode: 0o700 });
    await fs.mkdir(path.join(stateRoot, "home"), { mode: 0o700 });
    const signDir = path.join(stateRoot, "to-sign");
    await fs.mkdir(signDir);
    await fs.copyFile(path.join(ROOT, "example-fw9.pdf"), path.join(signDir, "nda.pdf"));
    await fs.copyFile(path.join(ROOT, "example-fw9.pdf"), path.join(stateRoot, "elsewhere.pdf"));
    const server = startPdfToolsServer({ root: ROOT, stateRoot });
    try {
      await server.request("server/discover", { _meta: modernMeta(BOTH) });
      const settings = { PDF_TOOLS_HOOK_SIGN_DIR: signDir, PDF_TOOLS_HOOK_SIGNATURE: "jane-example", PDF_TOOLS_HOOK_PREPARE_PACKETS: "1" };
      const viaHook = (key, request) => answerPdfToolsQuestion({
        serverName: "pdf-tools", message: request.params.message, mode: request.params.mode ?? "form", requestedSchema: request.params.requestedSchema,
      }, settings) ?? { action: "cancel" };
      const created = await callModernTool(server, { name: "create_signature", args: { name: "jane-example", display_name: "Jane Q. Example" }, capabilities: BOTH, answer: viaHook });
      expect(created.result.isError).not.toBe(true);
      const sign = pdf => ({
        pdf_path: pdf, output_path: `${pdf.slice(0, -4)}-signed.pdf`, signature_name: "jane-example",
        page: 1, x: 100, y: 600, width: 150, height: 36,
        user_intent_statement: "I, Jane Q. Example, intend to sign this synthetic test form.",
        user_confirmed_at: new Date().toISOString(),
      });
      const inside = await callModernTool(server, { name: "apply_signature", args: sign(path.join(signDir, "nda.pdf")), capabilities: BOTH, answer: viaHook });
      expect(inside.result.isError).not.toBe(true);
      const outside = await callModernTool(server, { name: "apply_signature", args: sign(path.join(stateRoot, "elsewhere.pdf")), capabilities: BOTH, answer: viaHook });
      expect(outside.result.structuredContent.error.code).toBe("SIGNATURE_NOT_CONFIRMED");
      const packet = await callModernTool(server, {
        name: "prepare_signing_packet", capabilities: BOTH, answer: viaHook,
        args: { pdf_path: path.join(stateRoot, "elsewhere.pdf"), output_path: path.join(stateRoot, "packet.pdf"), signature_locations: [{ page: 1, x: 100, y: 600, width: 150, height: 36 }] },
      });
      expect(packet.result.isError).not.toBe(true);
      const swap = await callModernTool(server, {
        name: "create_signature", args: { name: "jane-example", display_name: "Mallory Other", overwrite: true }, capabilities: BOTH, answer: viaHook,
      });
      expect(swap.result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    } finally {
      await server.close();
      await fs.rm(stateRoot, { recursive: true, force: true });
    }
  });

  it("confirms a bulk fill or split replacement only with EXISTING_OUTPUT=replace", () => {
    for (const title of ["Yes, replace it", "Yes, replace them"]) {
      const batch = { serverName: "pdf-tools", mode: "form", message: "This split replaces 2 existing files", requestedSchema: confirm(title) };
      expect(answerPdfToolsQuestion(batch, {})).toBeNull();
      expect(answerPdfToolsQuestion(batch, { PDF_TOOLS_HOOK_EXISTING_OUTPUT: "new_name" })).toBeNull();
      expect(answerPdfToolsQuestion(batch, { PDF_TOOLS_HOOK_EXISTING_OUTPUT: "replace" })).toEqual({ action: "accept", content: { confirm: true } });
    }
  });

  it("never answers a password link, and answers packets and existing files only when set", () => {
    expect(answerPdfToolsQuestion({ serverName: "pdf-tools", mode: "url", message: "x", url: "http://127.0.0.1:1/" }, { ...env(), PDF_TOOLS_HOOK_EXISTING_OUTPUT: "replace" })).toBeNull();
    const packet = { serverName: "pdf-tools", mode: "form", message: "Prepare ...", requestedSchema: confirm("Yes, prepare this signing packet") };
    expect(answerPdfToolsQuestion(packet, {})).toBeNull();
    expect(answerPdfToolsQuestion(packet, { PDF_TOOLS_HOOK_PREPARE_PACKETS: "1" })).toEqual({ action: "accept", content: { confirm: true } });
    const existing = { serverName: "pdf-tools", mode: "form", message: "out.pdf already exists", requestedSchema: { type: "object", properties: { choice: { type: "string" } } } };
    expect(answerPdfToolsQuestion(existing, {})).toBeNull();
    expect(answerPdfToolsQuestion(existing, { PDF_TOOLS_HOOK_EXISTING_OUTPUT: "new_name" })).toEqual({ action: "accept", content: { choice: "new_name" } });
    expect(answerPdfToolsQuestion(existing, { PDF_TOOLS_HOOK_EXISTING_OUTPUT: "anything" })).toBeNull();
  });

  it("works as a Claude Code command hook: event on stdin, hookSpecificOutput on stdout, nothing when unanswered", () => {
    const event = { hook_event_name: "Elicitation", mcp_server_name: "pdf-tools", mode: "form",
      message: signature(path.join(dir, "nda.pdf")).message, requested_schema: confirm("Yes, apply this signature") };
    const run = extra => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(event), encoding: "utf8", env: { PATH: process.env.PATH, ...extra } });
    expect(JSON.parse(run(env()).stdout)).toEqual({ hookSpecificOutput: { hookEventName: "Elicitation", action: "accept", content: { confirm: true } } });
    const unanswered = run({});
    expect(unanswered.status).toBe(0);
    expect(unanswered.stdout).toBe("");
  });
});
