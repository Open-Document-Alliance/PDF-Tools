#!/usr/bin/env node
// Answers PDF Tools' confirmation questions for an unattended run, within
// limits the operator sets. Without any setting it answers nothing, so every
// question stays a "no".
//
// Use it two ways:
// - Claude Code: as an Elicitation command hook (reads the hook event on stdin,
//   prints the answer on stdout). See "Automation" in the README.
// - Agent SDK (TypeScript): import answerPdfToolsQuestion and call it from
//   onElicitation.
//
// Settings (environment variables):
//   PDF_TOOLS_HOOK_SERVER           MCP server name to answer for (default "pdf-tools").
//   PDF_TOOLS_HOOK_SIGN_DIR         Sign only documents directly inside this folder, saving the
//                                   signed copy there too.
//   PDF_TOOLS_HOOK_SIGNATURE        ...and only with the saved signature of this name (its
//                                   signature_name, not its display name, which any agent can
//                                   set). Both must be set before anything is signed. Replacing
//                                   a saved signature asks too, and this hook never answers that.
//   PDF_TOOLS_HOOK_PREPARE_PACKETS  "1" to confirm prepare_signing_packet (draws boxes, signs nothing).
//   PDF_TOOLS_HOOK_EXISTING_OUTPUT  "new_name" to save beside an existing output, "replace" to
//                                   replace it (and to confirm a bulk fill or split that replaces
//                                   the files it lists). Unset: leave existing files and write nothing.
//
// Password pages are never answered: a person enters a password, or the
// document is unlocked some other way. PDF Tools still requires
// user_intent_statement and user_confirmed_at for every signature.
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PDF Tools shows the saved signature's name, its display name and the
// document as JSON strings, so no name can end its quote and pose as another
// part of the question.
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
const SIGNATURE = new RegExp(String.raw`^Apply the (signature|initials) saved as (${QUOTED}), shown as ${QUOTED}, to (${QUOTED}), page \d+, with its top-left corner .*? The signed copy is saved as (${QUOTED})\.`);

function sameFolder(file, folder) {
  try { return path.dirname(file) === realpathSync(folder); } catch { return false; }
}

// Returns { action, content } to answer, or null to leave the question to a
// person (which an unattended client turns into cancel).
export function answerPdfToolsQuestion({ serverName, message, mode, requestedSchema }, env = process.env) {
  if (serverName !== (env.PDF_TOOLS_HOOK_SERVER || "pdf-tools") || mode === "url") return null;
  const properties = requestedSchema?.properties ?? {};

  if (properties.choice) {
    const choice = env.PDF_TOOLS_HOOK_EXISTING_OUTPUT;
    return choice === "new_name" || choice === "replace" ? { action: "accept", content: { choice } } : null;
  }

  const title = properties.confirm?.title;
  if (title === "Yes, replace it" || title === "Yes, replace them") {
    // A bulk fill or split offers no new name: only "replace" answers it.
    return env.PDF_TOOLS_HOOK_EXISTING_OUTPUT === "replace" ? { action: "accept", content: { confirm: true } } : null;
  }
  if (title === "Yes, prepare this signing packet") {
    return env.PDF_TOOLS_HOOK_PREPARE_PACKETS === "1" ? { action: "accept", content: { confirm: true } } : null;
  }
  if (title === "Yes, apply this signature" || title === "Yes, apply this initials") {
    const match = SIGNATURE.exec(message ?? "");
    if (!match || !env.PDF_TOOLS_HOOK_SIGN_DIR || !env.PDF_TOOLS_HOOK_SIGNATURE) return null;
    let signature;
    let document;
    let signedCopy;
    try { [signature, document, signedCopy] = [match[2], match[3], match[4]].map(value => JSON.parse(value)); } catch { return null; }
    // The document and its signed copy both stay inside the folder.
    if (signature !== env.PDF_TOOLS_HOOK_SIGNATURE
        || ![document, signedCopy].every(file => path.isAbsolute(file) && sameFolder(file, env.PDF_TOOLS_HOOK_SIGN_DIR))) return null;
    return { action: "accept", content: { confirm: true } };
  }
  return null;
}

// Claude Code command hook: one Elicitation event on stdin, the answer on stdout.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => { input += chunk; });
  process.stdin.on("end", () => {
    let event;
    try { event = JSON.parse(input); } catch { return; }
    const answer = answerPdfToolsQuestion({
      serverName: event.mcp_server_name,
      message: event.message,
      mode: event.mode,
      requestedSchema: event.requested_schema,
    });
    // No output leaves the question to a person.
    if (answer) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "Elicitation", ...answer } }));
  });
}
