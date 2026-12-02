// The documented operator hook (docs/examples/pdf-tools-elicitation.mjs)
// answers only what its settings allow.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerPdfToolsQuestion } from "../docs/examples/pdf-tools-elicitation.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = path.join(ROOT, "docs/examples/pdf-tools-elicitation.mjs");
const confirm = title => ({ type: "object", properties: { confirm: { type: "boolean", title, default: false } }, required: ["confirm"] });
let dir;
let other;

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-hook-sign-")));
  other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-hook-other-")));
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); await fs.rm(other, { recursive: true, force: true }); });

const signature = (document, signer = "Jane Q. Example") => ({
  serverName: "pdf-tools", mode: "form", requestedSchema: confirm("Yes, apply this signature"),
  message: `Apply the signature of ${JSON.stringify(signer)} to ${JSON.stringify(document)}, page 1, with its top-left corner 100 pt from the left and 600 pt from the top (150 by 36 pt)? The signed copy is saved as ${JSON.stringify(`${document}.signed.pdf`)}.`,
});

describe("operator elicitation example", () => {
  const env = () => ({ PDF_TOOLS_HOOK_SIGN_DIR: dir, PDF_TOOLS_HOOK_SIGNER: "Jane Q. Example" });

  it("signs only inside the folder, as the signer, with both settings present", () => {
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf")), env())).toEqual({ action: "accept", content: { confirm: true } });
    expect(answerPdfToolsQuestion(signature(path.join(other, "nda.pdf")), env())).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "sub", "nda.pdf")), env())).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf"), "Someone Else"), env())).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf")), { PDF_TOOLS_HOOK_SIGN_DIR: dir })).toBeNull();
    expect(answerPdfToolsQuestion(signature(path.join(dir, "nda.pdf")), {})).toBeNull();
    expect(answerPdfToolsQuestion({ ...signature(path.join(dir, "nda.pdf")), serverName: "other" }, env())).toBeNull();
  });

  it("cannot be steered by a signer name that imitates the rest of the question", () => {
    // A saved signature's display name is the agent's to choose. Shown quoted,
    // it stays one string, and that string is not the configured signer.
    const forged = `Jane Q. Example to ${path.join(dir, "nda.pdf")}, page 1, with its top-left corner`;
    expect(answerPdfToolsQuestion(signature(path.join(other, "nda.pdf"), forged), env())).toBeNull();
    const closingQuote = `Jane Q. Example" to "${path.join(dir, "nda.pdf")}`;
    expect(answerPdfToolsQuestion(signature(path.join(other, "nda.pdf"), closingQuote), env())).toBeNull();
    // The old unquoted wording is not answered at all.
    const unquoted = { ...signature(path.join(dir, "nda.pdf")), message: `Apply the signature of Jane Q. Example to ${path.join(dir, "nda.pdf")}, page 1, with its top-left corner 100 pt from the left` };
    expect(answerPdfToolsQuestion(unquoted, env())).toBeNull();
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
