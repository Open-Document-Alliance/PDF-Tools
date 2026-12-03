// What a person approved, enforced where PDF Tools writes.
//
// When the client can ask the person (form-mode elicitation), every tool call
// runs inside an approved plan: the existing files it may replace (each with
// the exact identity the person was shown, or the one document an in-place
// edit changes), and the signature or signing packet the person confirmed,
// bound to the bytes of the document and saved signature they were shown.
// The writers check each write against that plan, so a tool cannot replace a
// file, stamp a signature or prepare a packet the plan does not name, however
// it reads its own arguments. Creating a new file replaces nothing and needs no
// plan entry; the atomic writer already refuses a target that exists.
//
// Outside a form call (clients without form-mode elicitation, and the hosted
// service), every check here does nothing, so their behaviour is unchanged.
// Inside one, a write with no approved plan is refused: a form call that lost
// its plan never falls back to writing unchecked.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import path from "node:path";

const approved = new AsyncLocalStorage();

export class WriteNotApprovedError extends Error {
  constructor(message) {
    super(message);
    this.name = "WriteNotApprovedError";
    this.code = "WRITE_NOT_APPROVED";
  }
}

// { canonical_path, size_bytes, sha256 } in either spelling, or null.
export function normalizeIdentity(identity) {
  if (!identity || typeof identity !== "object") return null;
  const canonicalPath = identity.canonical_path ?? identity.canonicalPath;
  const sizeBytes = identity.size_bytes ?? identity.sizeBytes;
  const sha256 = identity.sha256;
  if (typeof canonicalPath !== "string" || !Number.isSafeInteger(sizeBytes) || typeof sha256 !== "string") return null;
  return { canonical_path: canonicalPath, size_bytes: sizeBytes, sha256 };
}

function sameIdentity(left, right) {
  const a = normalizeIdentity(left);
  const b = normalizeIdentity(right);
  return a !== null && b !== null && a.canonical_path === b.canonical_path && a.size_bytes === b.size_bytes && a.sha256 === b.sha256;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// A stable hash of a plan: what a question's answer is bound to.
export function planHash(plan) {
  return createHash("sha256").update(canonicalJson(plan)).digest("hex");
}

export function emptyPlan(tool) {
  return { tool, replaces: [], signature: null, packet: null };
}

// Marks a call from a client that can ask in form mode, before its plan
// exists. Until runWithApprovedPlan supplies one, every check refuses.
export function runFormCall(work) {
  return approved.run(Object.freeze({ formCall: true, missing: true }), work);
}

export function runWithApprovedPlan(plan, work) {
  return approved.run(Object.freeze({
    formCall: true,
    tool: plan.tool,
    replaces: Object.freeze((plan.replaces ?? []).map(entry => Object.freeze({ ...entry, identity: normalizeIdentity(entry.identity) }))),
    signature: plan.signature ? Object.freeze({ ...plan.signature }) : null,
    packet: plan.packet ? Object.freeze({ ...plan.packet }) : null,
  }), work);
}

export function currentApprovedPlan() {
  const store = approved.getStore();
  return store && !store.missing ? store : null;
}

// The approved plan, null outside a form call, or a refusal inside one that
// has no plan.
function planForWrite(what) {
  const store = approved.getStore();
  if (!store) return null;
  if (store.missing) {
    throw new WriteNotApprovedError(`Nothing was written: ${what} was attempted in a call that has no approved plan.`);
  }
  return store;
}

// Every write that replaces an existing file must be one the plan names, with
// the identity the person was shown. The atomic writer then refuses at commit
// if the file no longer has that identity.
export function assertApprovedOutputs(entries) {
  const plan = planForWrite("a file write");
  if (!plan) return;
  for (const entry of entries) {
    if (entry.overwrite !== true) continue;
    const expected = normalizeIdentity(entry.expectedExistingIdentity);
    if (!expected || !plan.replaces.some(allowed => sameIdentity(allowed.identity, expected))) {
      throw new WriteNotApprovedError(
        `Nothing was written: replacing ${path.basename(String(entry.targetPath ?? expected?.canonical_path ?? "the file"))} `
        + "was not part of what the person approved for this call.",
      );
    }
  }
}

// The signature a tool is about to stamp must be the one the person confirmed:
// the same document bytes and the same saved signature record.
export function assertApprovedSignature({ documentSha256, signatureSha256 }) {
  const plan = planForWrite("a signature");
  if (!plan) return;
  const signature = plan.signature;
  if (!signature || signature.document_sha256 !== documentSha256 || signature.signature_sha256 !== signatureSha256) {
    throw new WriteNotApprovedError(
      "No signature was applied: the document or saved signature is not the one the person confirmed. Nothing was written.",
    );
  }
}

export function assertApprovedPacket({ documentSha256 }) {
  const plan = planForWrite("a signing packet");
  if (!plan) return;
  if (!plan.packet || plan.packet.document_sha256 !== documentSha256) {
    throw new WriteNotApprovedError(
      "The signing packet was not prepared: the document is not the one the person confirmed. Nothing was written.",
    );
  }
}
