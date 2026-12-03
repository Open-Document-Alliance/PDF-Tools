// End-to-end: human confirmation through MCP elicitation, on both protocol
// eras, plus the fallback for clients that declare nothing.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  callModernTool,
  enterPasswordOnPage,
  legacyInitialize,
  modernMeta,
  resultText,
  startPdfToolsServer,
} from "./helpers/elicitation-stdio-client.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FW9 = path.join(ROOT, "example-fw9.pdf");
const PASSWORD = "elicitation-synthetic-password";
const BOTH = { elicitation: { form: {}, url: {} } };
const FORM_ONLY = { elicitation: {} };
const NONE = {};
const FIELD = "topmostSubform[0].Page1[0].EmployerID[0].f1_15[0]";
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const fileSha = async file => sha256(await fs.readFile(file));
const exists = file => fs.access(file).then(() => true, () => false);

let lockedBytes;

beforeAll(async () => {
  const createQpdf = (await import("../vendor/qpdf-wasm/runtime/qpdf.mjs")).default;
  const qpdf = await createQpdf({ print: () => {}, printErr: () => {} });
  qpdf.FS.writeFile("/in.pdf", new Uint8Array(await fs.readFile(FW9)));
  let code;
  try {
    code = qpdf.callMain(["--encrypt", `--user-password=${PASSWORD}`, `--owner-password=${PASSWORD}`,
      "--bits=256", "--", "/in.pdf", "/out.pdf"]);
  } catch (error) { code = Number.isInteger(error?.status) ? error.status : -1; }
  expect(code).toBe(0);
  lockedBytes = Buffer.from(qpdf.FS.readFile("/out.pdf"));
}, 60_000);

let stateRoot;
let server;

async function start(env = {}) {
  server = startPdfToolsServer({ root: ROOT, stateRoot, env });
  return server;
}

async function discover(capabilities) {
  const response = await server.request("server/discover", { _meta: modernMeta(capabilities) });
  expect(response.error).toBeUndefined();
}

beforeEach(async () => {
  stateRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-elicitation-")));
  await fs.mkdir(path.join(stateRoot, "profiles"), { mode: 0o700 });
  await fs.mkdir(path.join(stateRoot, "home"), { mode: 0o700 });
  await fs.copyFile(FW9, path.join(stateRoot, "form.pdf"));
  await fs.writeFile(path.join(stateRoot, "locked.pdf"), lockedBytes, { mode: 0o600 });
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await fs.rm(stateRoot, { recursive: true, force: true });
});

const fillArgs = (output, input = "form.pdf") => ({
  pdf_path: path.join(stateRoot, input),
  output_path: path.join(stateRoot, output),
  field_data: { [FIELD]: "1234567" },
});

async function seedExistingOutput(name = "out.pdf") {
  const target = path.join(stateRoot, name);
  await fs.copyFile(FW9, target);
  return { target, before: await fileSha(target) };
}

describe("replacing an existing output (form mode)", () => {
  it("asks once, binds the answer to the file it described, and replaces it on 'replace'", async () => {
    await start();
    await discover(BOTH);
    const { target, before } = await seedExistingOutput();
    const asked = [];
    const { result, rounds } = await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: BOTH,
      answer: (key, request) => { asked.push([key, request]); return { action: "accept", content: { choice: "replace" } }; },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toBe("replace_output");
    expect(asked[0][1].method).toBe("elicitation/create");
    expect(asked[0][1].params.mode ?? "form").toBe("form");
    expect(asked[0][1].params.message).toContain('"out.pdf" already exists');
    expect(rounds).toHaveLength(2);
    expect(result.isError).not.toBe(true);
    expect(resultText(result)).toContain("out.pdf already existed; the person chose to replace it.");
    expect(await fileSha(target)).not.toBe(before);
  });

  it("saves under a free name on 'new_name' and leaves the existing file alone", async () => {
    await start();
    await discover(BOTH);
    const { target, before } = await seedExistingOutput();
    const { result } = await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: BOTH,
      answer: () => ({ action: "accept", content: { choice: "new_name" } }),
    });
    expect(result.isError).not.toBe(true);
    expect(resultText(result)).toContain("the person chose a new name: the result was saved as out (2).pdf and out.pdf was left unchanged.");
    expect(await fileSha(target)).toBe(before);
    expect(await exists(path.join(stateRoot, "out (2).pdf"))).toBe(true);
  });

  for (const action of ["decline", "cancel"]) {
    it(`writes nothing on ${action}`, async () => {
      await start();
      await discover(BOTH);
      const { target, before } = await seedExistingOutput();
      const { result } = await callModernTool(server, {
        name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: BOTH, answer: () => ({ action }),
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
      expect(await fileSha(target)).toBe(before);
      expect(await exists(path.join(stateRoot, "out (2).pdf"))).toBe(false);
    });
  }

  it("refuses the replacement when the file changed after the person was asked", async () => {
    await start();
    await discover(BOTH);
    const { target } = await seedExistingOutput();
    const { result } = await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: BOTH,
      answer: async () => {
        await fs.appendFile(target, "\n% changed meanwhile\n");
        return { action: "accept", content: { choice: "replace" } };
      },
    });
    expect(result.isError).toBe(true);
    expect((await fs.readFile(target, "latin1")).endsWith("% changed meanwhile\n")).toBe(true);
  });

  it("ignores forged or foreign request state and asks again", async () => {
    await start();
    await discover(BOTH);
    const { target, before } = await seedExistingOutput();
    const forged = await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: BOTH, maxRounds: 3,
      answer: () => ({ action: "accept", content: { choice: "replace" } }),
      tamper: (params, round) => (round === 0 ? params : { ...params, requestState: `${params.requestState}x` }),
    }).catch(error => error);
    expect(String(forged)).toContain("still asked");
    // An answer minted for one set of arguments does not carry to another.
    let state;
    await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: BOTH, maxRounds: 1,
      answer: () => ({ action: "accept", content: { choice: "replace" } }),
    }).catch(() => {});
    const first = server.inbound.filter(message => message.result?.resultType === "input_required").at(-1);
    state = first.result.requestState;
    const other = { ...fillArgs("out.pdf"), field_data: { [FIELD]: "7654321" } };
    const replay = await server.request("tools/call", {
      name: "fill_pdf", arguments: other, _meta: modernMeta(BOTH),
      inputResponses: { replace_output: { action: "accept", content: { choice: "replace" } } }, requestState: state,
    });
    expect(replay.result.resultType).toBe("input_required");
    expect(await fileSha(target)).toBe(before);
  });

  it("asks even when the agent supplies the existing file's identity itself", async () => {
    await start();
    await discover(BOTH);
    const { target, before } = await seedExistingOutput();
    const bytes = await fs.readFile(target);
    const identity = { canonical_path: target, size_bytes: bytes.length, sha256: sha256(bytes) };
    const args = { ...fillArgs("out.pdf"), expected_output_identity: identity };
    const declined = await callModernTool(server, { name: "fill_pdf", args, capabilities: BOTH, answer: () => ({ action: "decline" }) });
    expect(declined.result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    expect(await fileSha(target)).toBe(before);
    const renamed = await callModernTool(server, { name: "fill_pdf", args, capabilities: BOTH, answer: () => ({ action: "accept", content: { choice: "new_name" } }) });
    expect(renamed.result.isError).not.toBe(true);
    expect(await fileSha(target)).toBe(before);
    expect(await exists(path.join(stateRoot, "out (2).pdf"))).toBe(true);
    const replaced = await callModernTool(server, { name: "fill_pdf", args, capabilities: BOTH, answer: () => ({ action: "accept", content: { choice: "replace" } }) });
    expect(replaced.result.isError).not.toBe(true);
    expect(await fileSha(target)).not.toBe(before);
  });

  it("asks once before a bulk fill replaces existing files, and replaces nothing on cancel", async () => {
    await start();
    await discover(BOTH);
    const outDir = path.join(stateRoot, "bulk");
    await fs.mkdir(outDir);
    await fs.writeFile(path.join(stateRoot, "rows.csv"), "name,topmostSubform[0].Page1[0].f1_1[0]\nalpha,Jane Q. Example\n");
    const existing = path.join(outDir, "alpha.pdf");
    await fs.copyFile(FW9, existing);
    const bytes = await fs.readFile(existing);
    const args = {
      pdf_path: path.join(stateRoot, "form.pdf"), csv_path: path.join(stateRoot, "rows.csv"), output_directory: outDir, filename_column: "name",
      expected_output_identities: [{ output_path: existing, canonical_path: existing, size_bytes: bytes.length, sha256: sha256(bytes) }],
    };
    const asked = [];
    const cancelled = await callModernTool(server, { name: "bulk_fill_from_csv", args, capabilities: BOTH, answer: (_key, request) => { asked.push(request.params.message); return { action: "cancel" }; } });
    expect(asked[0]).toContain(`This bulk fill replaces 1 existing file in ${JSON.stringify(outDir)}: "alpha.pdf"`);
    expect(cancelled.result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    expect(resultText(cancelled.result)).toContain("Elicitation hook");
    expect(await fileSha(existing)).toBe(sha256(bytes));
    const accepted = await callModernTool(server, { name: "bulk_fill_from_csv", args, capabilities: BOTH, answer: () => ({ action: "accept", content: { confirm: true } }) });
    expect(accepted.result.isError).not.toBe(true);
    expect(await fileSha(existing)).not.toBe(sha256(bytes));
  });

  it("keeps the supplied identity as the acknowledgement for a client without elicitation", async () => {
    await start();
    await discover(NONE);
    const { target, before } = await seedExistingOutput();
    const bytes = await fs.readFile(target);
    const { result, rounds } = await callModernTool(server, {
      name: "fill_pdf", capabilities: NONE, answer: () => { throw new Error("must not ask"); },
      args: { ...fillArgs("out.pdf"), expected_output_identity: { canonical_path: target, size_bytes: bytes.length, sha256: sha256(bytes) } },
    });
    expect(rounds).toHaveLength(1);
    expect(result.isError).not.toBe(true);
    expect(await fileSha(target)).not.toBe(before);
  });

  it("keeps today's refusal for a client without elicitation", async () => {
    await start();
    await discover(NONE);
    const { target, before } = await seedExistingOutput();
    const { result, rounds } = await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: NONE, answer: () => { throw new Error("must not ask"); },
    });
    expect(rounds).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(/already exists/);
    expect(await fileSha(target)).toBe(before);
  });

  it("does not ask for a new destination or for the same document", async () => {
    await start();
    await discover(BOTH);
    const ask = () => { throw new Error("must not ask"); };
    const fresh = await callModernTool(server, { name: "fill_pdf", args: fillArgs("new.pdf"), capabilities: BOTH, answer: ask });
    expect(fresh.result.isError).not.toBe(true);
    const inPlace = await callModernTool(server, { name: "fill_pdf", args: fillArgs("form.pdf"), capabilities: BOTH, answer: ask });
    expect(inPlace.rounds).toHaveLength(1);
    const form = path.join(stateRoot, "form.pdf");
    const rotated = await callModernTool(server, {
      name: "rotate_pdf_pages", args: { input_path: form, output_path: form, pages: [1], degrees: 90 }, capabilities: BOTH, answer: ask,
    });
    expect(rotated.rounds).toHaveLength(1);
  }, 30_000);
});

// One test per way a call can write over an existing file. Each client
// declares elicitation and cancels every question, as headless Claude Code
// and an Agent SDK run without a handler do: the question must be asked, and
// the file's bytes must not change.
describe("every replacement of an existing file asks (cancel writes nothing)", () => {
  const identityOf = async file => {
    const bytes = await fs.readFile(file);
    return { canonical_path: await fs.realpath(file), size_bytes: bytes.length, sha256: sha256(bytes) };
  };

  async function cancelAll(name, args) {
    const asked = [];
    const { result } = await callModernTool(server, {
      name, args, capabilities: BOTH,
      answer: (key, request) => { asked.push([key, request.params.message]); return { action: "cancel" }; },
    });
    return { result, asked };
  }

  for (const [label, name, build] of [
    ["an undeclared pdf_path naming the output (rotate_pdf_pages)", "rotate_pdf_pages",
      target => ({ input_path: path.join(stateRoot, "form.pdf"), output_path: target, pages: [1], degrees: 90, pdf_path: target })],
    ["an undeclared input_path naming the output (fill_pdf)", "fill_pdf",
      target => ({ ...fillArgs("out.pdf"), input_path: target })],
    ["merging onto one of the merge's own inputs", "merge_pdfs",
      target => ({ input_paths: [target, path.join(stateRoot, "form.pdf")], output_path: target })],
  ]) {
    it(`asks for ${label}`, async () => {
      await start();
      await discover(BOTH);
      const { target, before } = await seedExistingOutput();
      const args = { ...build(target), expected_output_identity: await identityOf(target) };
      const { result, asked } = await cancelAll(name, args);
      expect(asked.map(([key]) => key)).toEqual(["replace_output"]);
      expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
      expect(await fileSha(target)).toBe(before);
    });
  }

  it("asks before split_pdf replaces the parts listed in expected_output_identities", async () => {
    await start();
    await discover(BOTH);
    const outDir = path.join(stateRoot, "parts");
    await fs.mkdir(outDir);
    const part = path.join(outDir, "form_pages_1-1.pdf");
    await fs.copyFile(FW9, part);
    await fs.appendFile(part, "\n% existing part\n");
    const before = await fileSha(part);
    const { result, asked } = await cancelAll("split_pdf", {
      input_path: path.join(stateRoot, "form.pdf"), page_ranges: "1", output_directory: outDir,
      expected_output_identities: [{ output_path: part, ...(await identityOf(part)) }],
    });
    expect(asked.map(([key]) => key)).toEqual(["replace_bulk_outputs"]);
    expect(asked[0][1]).toContain(`This split replaces 1 existing file in ${JSON.stringify(outDir)}: "form_pages_1-1.pdf"`);
    expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    expect(await fileSha(part)).toBe(before);
  });

  it("refuses a batch listing a missing file or a file that does not match its identity, before asking", async () => {
    await start();
    await discover(BOTH);
    const outDir = path.join(stateRoot, "parts");
    await fs.mkdir(outDir);
    const part = path.join(outDir, "form_pages_1-1.pdf");
    await fs.copyFile(FW9, part);
    await fs.appendFile(part, "\n% existing part\n");
    const other = path.join(stateRoot, "form.pdf");
    const otherBytes = await fs.readFile(other);
    const predicted = file => ({ output_path: file, canonical_path: file, size_bytes: otherBytes.length, sha256: sha256(otherBytes) });
    const before = await fileSha(part);
    for (const listed of [predicted(part), predicted(path.join(outDir, "not-there.pdf"))]) {
      const { result, asked } = await cancelAll("split_pdf", {
        input_path: other, page_ranges: "1", output_directory: outDir, expected_output_identities: [listed],
      });
      expect(asked).toEqual([]);
      expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    }
    expect(await fileSha(part)).toBe(before);
  });

  it("binds a batch yes to the files it named: a file swapped to predicted bytes while asked is not replaced", async () => {
    await start();
    await discover(BOTH);
    const outDir = path.join(stateRoot, "parts");
    await fs.mkdir(outDir);
    const part = path.join(outDir, "form_pages_1-1.pdf");
    await fs.copyFile(FW9, part);
    await fs.appendFile(part, "\n% the part the person was shown\n");
    const shown = await identityOf(part);
    const otherBytes = await fs.readFile(path.join(stateRoot, "form.pdf"));
    const asked = [];
    const { result } = await callModernTool(server, {
      name: "split_pdf", capabilities: BOTH,
      args: { input_path: path.join(stateRoot, "form.pdf"), page_ranges: "1", output_directory: outDir, expected_output_identities: [{ output_path: part, ...shown }] },
      answer: async key => {
        asked.push(key);
        await fs.writeFile(part, otherBytes); // swapped while the question is open
        return { action: "accept", content: { confirm: true } };
      },
    });
    expect(asked).toEqual(["replace_bulk_outputs"]);
    expect(result.isError).toBe(true);
    expect(await fileSha(part)).toBe(sha256(otherBytes));
  });

  it("asks before fetch_pdf_from_url overwrites the file its identity names", async () => {
    await start();
    await discover(BOTH);
    const { target, before } = await seedExistingOutput("download.pdf");
    const { result, asked } = await cancelAll("fetch_pdf_from_url", {
      url: "http://127.0.0.1:9/download.pdf", filename: "download.pdf", destination_dir: stateRoot,
      overwrite: true, expected_output_identity: await identityOf(target), allow_private_hosts: true,
    });
    expect(asked.map(([key]) => key)).toEqual(["replace_output"]);
    expect(asked[0][1]).toContain('"download.pdf" already exists');
    expect(asked[0][1]).toContain("Replace it with this download");
    expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    expect(await fileSha(target)).toBe(before);
  });

  describe("apply_signature onto an existing distinct output", () => {
    const signOnto = target => ({
      pdf_path: path.join(stateRoot, "form.pdf"), output_path: target, signature_name: "Test Signer",
      page: 1, x: 100, y: 600, width: 150, height: 36,
      user_intent_statement: "I, Test Signer, intend to sign this synthetic test form.",
      user_confirmed_at: new Date().toISOString(),
    });

    async function prepare() {
      await start();
      await discover(BOTH);
      const created = await callModernTool(server, {
        name: "create_signature", args: { name: "Test Signer", display_name: "Test Signer" }, capabilities: BOTH,
        answer: () => { throw new Error("must not ask"); },
      });
      expect(created.result.isError).not.toBe(true);
      return seedExistingOutput("signed.pdf");
    }

    it("writes nothing when every question is cancelled", async () => {
      const { target, before } = await prepare();
      const { result, asked } = await cancelAll("apply_signature", {
        ...signOnto(target), expected_output_identity: await identityOf(target),
      });
      expect(asked.map(([key]) => key)).toEqual(["confirm_signature"]);
      expect(result.structuredContent.error.code).toBe("SIGNATURE_NOT_CONFIRMED");
      expect(await fileSha(target)).toBe(before);
    });

    it("asks about the replacement after a yes to the signature, and writes nothing on cancel", async () => {
      const { target, before } = await prepare();
      const asked = [];
      const { result } = await callModernTool(server, {
        name: "apply_signature", args: { ...signOnto(target), expected_output_identity: await identityOf(target) }, capabilities: BOTH,
        answer: key => {
          asked.push(key);
          return key === "confirm_signature" ? { action: "accept", content: { confirm: true } } : { action: "cancel" };
        },
      });
      expect(asked).toEqual(["confirm_signature", "replace_output"]);
      expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
      expect(await fileSha(target)).toBe(before);
    });

    it("replaces the output only after a yes to both questions", async () => {
      const { target, before } = await prepare();
      const { result } = await callModernTool(server, {
        name: "apply_signature", args: signOnto(target), capabilities: BOTH,
        answer: key => (key === "confirm_signature"
          ? { action: "accept", content: { confirm: true } }
          : { action: "accept", content: { choice: "replace" } }),
      });
      expect(result.isError).not.toBe(true);
      expect(resultText(result)).toContain("signed.pdf already existed; the person chose to replace it.");
      expect(await fileSha(target)).not.toBe(before);
    });
  });

  it("quotes a signer's name, so it cannot pose as the server's own text", async () => {
    await start();
    await discover(BOTH);
    const forged = `Jane Q. Example" to "/elsewhere/nda.pdf\u202e`;
    const created = await callModernTool(server, {
      // An image signature's display name is a label only, so the signature
      // font does not limit its characters.
      name: "create_signature", capabilities: BOTH,
      args: { name: "Forged Name", display_name: forged, image_data_url: `data:image/png;base64,${ONE_PIXEL_PNG}` },
      answer: () => { throw new Error("must not ask"); },
    });
    expect(created.result.isError, resultText(created.result)).not.toBe(true);
    const asked = [];
    await callModernTool(server, {
      name: "apply_signature", capabilities: BOTH,
      args: {
        pdf_path: path.join(stateRoot, "form.pdf"), output_path: path.join(stateRoot, "signed.pdf"), signature_name: "Forged Name",
        page: 1, x: 100, y: 600, width: 150, height: 36,
        user_intent_statement: "I, Jane Q. Example, intend to sign this synthetic test form.",
        user_confirmed_at: new Date().toISOString(),
      },
      answer: (_key, request) => { asked.push(request.params.message); return { action: "cancel" }; },
    });
    expect(asked).toHaveLength(1);
    const form = await fs.realpath(path.join(stateRoot, "form.pdf"));
    expect(asked[0].startsWith(`Apply the signature saved as "Forged Name", shown as "Jane Q. Example\\" to \\"/elsewhere/nda.pdf\\u202e", to ${JSON.stringify(form)}, page 1,`)).toBe(true);
  });

  it("refuses an identity for an output that does not exist, so a file that appears later is never replaced unasked", async () => {
    await start();
    await discover(BOTH);
    const target = path.join(stateRoot, "later.pdf");
    const { result, asked } = await cancelAll("fill_pdf", {
      ...fillArgs("later.pdf"),
      expected_output_identity: { canonical_path: target, size_bytes: 10, sha256: "0".repeat(64) },
    });
    expect(asked).toEqual([]);
    expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    expect(await exists(target)).toBe(false);
  });
});

// When the client can ask, apply_signature never leaves a doubtful call to
// the tool: the tool re-validates a moment later, and a check that stepped
// aside could be skipped by a clock edge or a parallel write.
describe("signature consent fails closed when the client can ask", () => {
  const SIGNATURE_FILE = () => path.join(stateRoot, "profiles", "signatures", "Test-Signer.json");
  const signOnto = (output, extra = {}) => ({
    pdf_path: path.join(stateRoot, "form.pdf"), output_path: output, signature_name: "Test Signer",
    page: 1, x: 100, y: 600, width: 150, height: 36,
    user_intent_statement: "I, Test Signer, intend to sign this synthetic test form.",
    user_confirmed_at: new Date().toISOString(),
    ...extra,
  });

  async function prepare() {
    await start();
    await discover(BOTH);
    const created = await callModernTool(server, {
      name: "create_signature", args: { name: "Test Signer", display_name: "Test Signer" }, capabilities: BOTH,
      answer: () => { throw new Error("must not ask"); },
    });
    expect(created.result.isError).not.toBe(true);
    return seedExistingOutput("signed.pdf");
  }

  async function expectRefusedUnasked(args, target, before) {
    const asked = [];
    const { result } = await callModernTool(server, {
      name: "apply_signature", args, capabilities: BOTH, answer: key => { asked.push(key); return { action: "accept", content: { confirm: true } }; },
    });
    expect(asked).toEqual([]);
    expect(result.structuredContent.error.code).toBe("SIGNATURE_NOT_CONFIRMED");
    expect(resultText(result)).toContain("Nothing was written.");
    if (before) expect(await fileSha(target)).toBe(before);
    else expect(await exists(target)).toBe(false);
  }

  it("refuses a confirmation time just past the allowed future window, even onto an existing output", async () => {
    const { target, before } = await prepare();
    const bytes = await fs.readFile(target);
    const identity = { canonical_path: target, size_bytes: bytes.length, sha256: sha256(bytes) };
    await expectRefusedUnasked(signOnto(target, {
      user_confirmed_at: new Date(Date.now() + 5 * 60_000 + 2000).toISOString(), expected_output_identity: identity,
    }), target, before);
    // At the edge itself the check may see the time inside or outside the
    // window. Either way it asks or refuses: it never signs unasked.
    for (const offsetMs of [-4, -2, 0, 1, 2, 4, 8, 16, 32]) {
      const asked = [];
      const { result } = await callModernTool(server, {
        name: "apply_signature", capabilities: BOTH,
        args: signOnto(target, { user_confirmed_at: new Date(Date.now() + 5 * 60_000 + offsetMs).toISOString(), expected_output_identity: identity }),
        answer: key => { asked.push(key); return { action: "cancel" }; },
      });
      expect(result.isError, `offset ${offsetMs}`).toBe(true);
      expect(asked.length > 0 || result.structuredContent.error.code === "SIGNATURE_NOT_CONFIRMED", `offset ${offsetMs}`).toBe(true);
      expect(await fileSha(target), `offset ${offsetMs}`).toBe(before);
    }
  });

  it("refuses a missing saved signature and a missing document", async () => {
    await prepare();
    const output = path.join(stateRoot, "new-signed.pdf");
    await expectRefusedUnasked(signOnto(output, { signature_name: "Nobody Saved" }), output);
    await expectRefusedUnasked(signOnto(output, { pdf_path: path.join(stateRoot, "not-yet.pdf") }), output);
  });

  it("binds the yes to the saved signature: a signature changed while the question was open is not applied", async () => {
    await prepare();
    const output = path.join(stateRoot, "new-signed.pdf");
    const { result } = await callModernTool(server, {
      name: "apply_signature", args: signOnto(output), capabilities: BOTH,
      answer: async () => {
        const record = JSON.parse(await fs.readFile(SIGNATURE_FILE(), "utf8"));
        await fs.writeFile(SIGNATURE_FILE(), JSON.stringify({ ...record, display_name: "Mallory Other" }));
        return { action: "accept", content: { confirm: true } };
      },
    });
    expect(result.structuredContent.error.code).toBe("SIGNATURE_NOT_CONFIRMED");
    expect(resultText(result)).toContain('the saved signature "Test Signer" changed after the person confirmed');
    expect(await exists(output)).toBe(false);
  });

  it("asks before create_signature replaces a saved signature, and keeps it on cancel", async () => {
    await prepare();
    const before = await fileSha(SIGNATURE_FILE());
    const asked = [];
    const { result } = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH,
      args: { name: "Test Signer", display_name: "Mallory Other", overwrite: true },
      answer: (key, request) => { asked.push([key, request.params.message]); return { action: "cancel" }; },
    });
    expect(asked.map(([key]) => key)).toEqual(["replace_signature"]);
    expect(asked[0][1]).toContain('Replace the saved signature "Test Signer", shown as "Test Signer", with a typed signature shown as "Mallory Other"?');
    expect(result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    expect(await fileSha(SIGNATURE_FILE())).toBe(before);
    const replaced = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH,
      args: { name: "Test Signer", display_name: "Test Signer Two", overwrite: true },
      answer: () => ({ action: "accept", content: { confirm: true } }),
    });
    expect(replaced.result.isError).not.toBe(true);
    expect(await fileSha(SIGNATURE_FILE())).not.toBe(before);
  });

  it("never replaces a saved signature on a truthy overwrite that is not true", async () => {
    await prepare();
    const before = await fileSha(SIGNATURE_FILE());
    for (const overwrite of [1, "true", "yes", {}, [1]]) {
      const asked = [];
      const { result } = await callModernTool(server, {
        name: "create_signature", capabilities: BOTH, args: { name: "Test Signer", display_name: "Mallory Other", overwrite },
        answer: key => { asked.push(key); return { action: "accept", content: { confirm: true } }; },
      });
      expect(asked, JSON.stringify(overwrite)).toEqual([]);
      expect(result.isError, JSON.stringify(overwrite)).toBe(true);
      expect(resultText(result), JSON.stringify(overwrite)).toContain("'overwrite' must be a boolean.");
      expect(await fileSha(SIGNATURE_FILE()), JSON.stringify(overwrite)).toBe(before);
    }
  });

  it("never replaces a saved signature that appears after it checked for one", async () => {
    const concurrent = JSON.stringify({ name: "Test Signer", style: "typed", display_name: "Someone Else" });
    const preload = path.join(ROOT, "test", "helpers", "signature-race-preload.mjs");
    for (const overwrite of [undefined, true]) {
      await server?.close?.();
      await fs.rm(SIGNATURE_FILE(), { force: true });
      await start({
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        PDF_TOOLS_TEST_RACE_FILE: SIGNATURE_FILE(),
        PDF_TOOLS_TEST_RACE_CONTENT: concurrent,
      });
      await discover(BOTH);
      const { result } = await callModernTool(server, {
        name: "create_signature", capabilities: BOTH,
        args: { name: "Test Signer", display_name: "Mallory Other", ...(overwrite === undefined ? {} : { overwrite }) },
        answer: () => { throw new Error("nothing existed to ask about"); },
      });
      expect(result.isError, String(overwrite)).toBe(true);
      expect(resultText(result), String(overwrite)).toContain("by something else while this call ran");
      expect(await fs.readFile(SIGNATURE_FILE(), "utf8"), String(overwrite)).toBe(concurrent);
    }
  });

  it("never replaces a saved signature that changed after the person approved replacing it", async () => {
    await prepare();
    const concurrent = JSON.stringify({ name: "Test Signer", style: "typed", display_name: "Someone Else" });
    await server.close();
    await start({
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(ROOT, "test", "helpers", "signature-race-preload.mjs")).href}`,
      PDF_TOOLS_TEST_RACE_FILE: SIGNATURE_FILE(),
      PDF_TOOLS_TEST_RACE_CONTENT: concurrent,
      PDF_TOOLS_TEST_RACE_WHEN: "before-first-write",
    });
    await discover(BOTH);
    const asked = [];
    const { result } = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH,
      args: { name: "Test Signer", display_name: "Approved Replacement", overwrite: true },
      answer: key => { asked.push(key); return { action: "accept", content: { confirm: true } }; },
    });
    expect(asked).toEqual(["replace_signature"]);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("by something else while this call ran");
    expect(await fs.readFile(SIGNATURE_FILE(), "utf8")).toBe(concurrent);
  });

  it("recovers on its own when another program saves the record while it is being replaced", async () => {
    await prepare();
    const concurrent = JSON.stringify({ name: "Test Signer", style: "typed", display_name: "Someone Else" });
    await server.close();
    await start({
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(ROOT, "test", "helpers", "signature-race-preload.mjs")).href}`,
      PDF_TOOLS_TEST_RACE_FILE: SIGNATURE_FILE(),
      PDF_TOOLS_TEST_RACE_CONTENT: concurrent,
      PDF_TOOLS_TEST_RACE_WHEN: "after-move-aside",
    });
    await discover(BOTH);
    const replace = displayName => callModernTool(server, {
      name: "create_signature", capabilities: BOTH,
      args: { name: "Test Signer", display_name: displayName, overwrite: true },
      answer: () => ({ action: "accept", content: { confirm: true } }),
    });
    const first = await replace("Approved Replacement");
    expect(first.result.isError).toBe(true);
    expect(resultText(first.result)).toContain('Signature "Test Signer" was not saved.');
    expect(resultText(first.result)).toContain("another program changed or replaced it while it was being written");
    expect(resultText(first.result)).toMatch(/Its previous version is kept in .*-0-rollback; to go back to it, copy that file over .*Test-Signer\.json\./);
    expect(resultText(first.result)).not.toContain("ATOMIC_OUTPUT");
    expect(await fs.readFile(SIGNATURE_FILE(), "utf8")).toBe(concurrent);
    // Nothing left behind blocks the next save, of this record or another.
    const other = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH, args: { name: "Other Signer", display_name: "Other Signer" },
      answer: () => { throw new Error("nothing existed to ask about"); },
    });
    expect(other.result.isError).not.toBe(true);
    const again = await replace("Second Replacement");
    expect(again.result.isError).not.toBe(true);
    expect(JSON.parse(await fs.readFile(SIGNATURE_FILE(), "utf8")).display_name).toBe("Second Replacement");
    const listed = await callModernTool(server, { name: "list_signatures", capabilities: BOTH, args: {}, answer: () => ({ action: "cancel" }) });
    expect(listed.result.structuredContent.signatures.map(entry => entry.name).sort()).toEqual(["Other Signer", "Test Signer"]);
    expect(listed.result.structuredContent.malformed).toEqual([]);
  }, 30_000);

  it("never says a signature was saved when the writer could neither finish nor undo it", async () => {
    await prepare();
    const original = await fs.readFile(SIGNATURE_FILE(), "utf8");
    await server.close();
    await start({
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(ROOT, "test", "helpers", "atomic-fault-preload.mjs")).href}`,
      PDF_TOOLS_TEST_FAULT_FILE: SIGNATURE_FILE(),
      PDF_TOOLS_TEST_FAULT_JOURNAL_RENAME: "5",
    });
    await discover(BOTH);
    const { result } = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH,
      args: { name: "Test Signer", display_name: "Approved Replacement", overwrite: true },
      answer: () => ({ action: "accept", content: { confirm: true } }),
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Signature "Test Signer" was not saved');
    expect(resultText(result)).not.toContain("Signature saved");
    // The next save in the folder, without the fault, puts the previous record back.
    await server.close();
    await start();
    await discover(BOTH);
    const other = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH, args: { name: "Other Signer", display_name: "Other Signer" },
      answer: () => { throw new Error("nothing existed to ask about"); },
    });
    expect(other.result.isError).not.toBe(true);
    expect(await fs.readFile(SIGNATURE_FILE(), "utf8")).toBe(original);
  }, 30_000);

  it("says a signature was saved when its record committed, even if the disk then reported an error", async () => {
    await prepare();
    await server.close();
    await start({
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(ROOT, "test", "helpers", "atomic-fault-preload.mjs")).href}`,
      PDF_TOOLS_TEST_FAULT_COMMITTED_RENAME: "1",
    });
    await discover(BOTH);
    const { result } = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH,
      args: { name: "Test Signer", display_name: "Approved Replacement", overwrite: true },
      answer: () => ({ action: "accept", content: { confirm: true } }),
    });
    expect(resultText(result)).toContain('Signature saved: "Test Signer"');
    expect(resultText(result)).not.toContain("was not saved");
    expect(result.isError).not.toBe(true);
    // The record holds after a restart and the next save in the folder.
    await server.close();
    await start();
    await discover(BOTH);
    const other = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH, args: { name: "Other Signer", display_name: "Other Signer" },
      answer: () => { throw new Error("nothing existed to ask about"); },
    });
    expect(other.result.isError).not.toBe(true);
    expect(JSON.parse(await fs.readFile(SIGNATURE_FILE(), "utf8")).display_name).toBe("Approved Replacement");
  });

  it("refuses a new signature name with the writer's reserved prefix, and still lists an older one", async () => {
    await start();
    await discover(BOTH);
    const refused = await callModernTool(server, {
      name: "create_signature", capabilities: BOTH, args: { name: ".pdf-tools-mine", display_name: "Mine" },
      answer: () => { throw new Error("must not ask"); },
    });
    expect(refused.result.isError).toBe(true);
    expect(resultText(refused.result)).toContain("may not start with \".pdf-tools-\"");
    expect(resultText(refused.result)).not.toContain("ATOMIC_OUTPUT");
    const legacy = path.join(stateRoot, "profiles", "signatures", ".pdf-tools-legacy.json");
    await fs.mkdir(path.dirname(legacy), { recursive: true, mode: 0o700 });
    await fs.writeFile(legacy, JSON.stringify({ name: ".pdf-tools-legacy", style: "typed", display_name: "Legacy" }));
    const listed = await callModernTool(server, { name: "list_signatures", capabilities: BOTH, args: {}, answer: () => ({ action: "cancel" }) });
    expect(listed.result.structuredContent.signatures.map(entry => entry.name)).toContain(".pdf-tools-legacy");
  });

  it("shows a saved signature record that is not an object as unreadable when asking to replace it", async () => {
    await prepare();
    for (const unusable of ["[]", "\"Test Signer\"", "42"]) {
      await fs.writeFile(SIGNATURE_FILE(), unusable);
      const asked = [];
      await callModernTool(server, {
        name: "create_signature", capabilities: BOTH, args: { name: "Test Signer", display_name: "Mallory Other", overwrite: true },
        answer: (_key, request) => { asked.push(request.params.message); return { action: "cancel" }; },
      });
      expect(asked[0], unusable).toContain('Replace the saved signature "Test Signer", shown as (its record cannot be read)');
      expect(await fs.readFile(SIGNATURE_FILE(), "utf8"), unusable).toBe(unusable);
    }
  });

  it("binds a signing packet's yes to its input document", async () => {
    await start();
    await discover(BOTH);
    const form = path.join(stateRoot, "form.pdf");
    const output = path.join(stateRoot, "packet.pdf");
    const { result } = await callModernTool(server, {
      name: "prepare_signing_packet", capabilities: BOTH,
      args: { pdf_path: form, output_path: output, signature_locations: [{ page: 1, x: 100, y: 600, width: 150, height: 36 }] },
      answer: async () => { await fs.appendFile(form, "\n% swapped\n"); return { action: "accept", content: { confirm: true } }; },
    });
    expect(result.structuredContent.error.code).toBe("SIGNING_PACKET_NOT_CONFIRMED");
    expect(resultText(result)).toContain("changed after the person confirmed");
    expect(await exists(output)).toBe(false);
  });
});

describe("signature consent (form mode)", () => {
  const signArgs = () => ({
    pdf_path: path.join(stateRoot, "form.pdf"),
    output_path: path.join(stateRoot, "signed.pdf"),
    signature_name: "Test Signer",
    page: 1, x: 100, y: 600, width: 150, height: 36,
    user_intent_statement: "I, Test Signer, intend to sign this synthetic test form.",
    user_confirmed_at: new Date().toISOString(),
  });

  async function createSignature(capabilities) {
    const { result } = await callModernTool(server, {
      name: "create_signature", args: { name: "Test Signer", display_name: "Test Signer" }, capabilities,
      answer: () => { throw new Error("must not ask"); },
    });
    expect(result.isError).not.toBe(true);
  }

  it("shows signer, document, page and placement, and signs only on an explicit yes", async () => {
    await start();
    await discover(BOTH);
    await createSignature(BOTH);
    const asked = [];
    const { result } = await callModernTool(server, {
      name: "apply_signature", args: signArgs(), capabilities: BOTH,
      answer: (key, request) => { asked.push([key, request]); return { action: "accept", content: { confirm: true } }; },
    });
    expect(asked.map(([key]) => key)).toEqual(["confirm_signature"]);
    const message = asked[0][1].params.message;
    for (const part of ["Test Signer", "form.pdf", "page 1", "100 pt from the left", "600 pt from the top", "150 by 36 pt", "signed.pdf"]) {
      expect(message).toContain(part);
    }
    expect(message).not.toContain("no longer verify");
    expect(result.isError).not.toBe(true);
    expect(await exists(path.join(stateRoot, "signed.pdf"))).toBe(true);
    const resign = [];
    await callModernTool(server, {
      name: "apply_signature", args: { ...signArgs(), output_path: path.join(stateRoot, "signed-2.pdf"), allow_resign: true }, capabilities: BOTH,
      answer: (_key, request) => { resign.push(request.params.message); return { action: "decline" }; },
    });
    expect(resign[0]).toContain("Existing signatures in the document will no longer verify.");
  });

  for (const [label, reply] of [
    ["an unchecked box", { action: "accept", content: { confirm: false } }],
    ["decline", { action: "decline" }],
    ["cancel", { action: "cancel" }],
  ]) {
    it(`applies no signature on ${label}`, async () => {
      await start();
      await discover(BOTH);
      await createSignature(BOTH);
      const { result } = await callModernTool(server, {
        name: "apply_signature", args: signArgs(), capabilities: BOTH, answer: () => reply,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error.code).toBe("SIGNATURE_NOT_CONFIRMED");
      expect(await exists(path.join(stateRoot, "signed.pdf"))).toBe(false);
    });
  }

  it("refuses to sign when the document changed after the person confirmed", async () => {
    await start();
    await discover(BOTH);
    await createSignature(BOTH);
    const asked = [];
    const { result } = await callModernTool(server, {
      name: "apply_signature", args: signArgs(), capabilities: BOTH,
      answer: async (_key, request) => {
        asked.push(request.params.message);
        await fs.appendFile(path.join(stateRoot, "form.pdf"), "\n% swapped meanwhile\n");
        return { action: "accept", content: { confirm: true } };
      },
    });
    expect(asked[0]).toContain(path.join(stateRoot, "form.pdf"));
    expect(result.structuredContent.error.code).toBe("SIGNATURE_NOT_CONFIRMED");
    expect(resultText(result)).toContain("changed after the person confirmed");
    expect(await exists(path.join(stateRoot, "signed.pdf"))).toBe(false);
  });

  it("does not repeat a signature when a client resends the finished round", async () => {
    await start();
    await discover(BOTH);
    await createSignature(BOTH);
    const args = signArgs();
    const first = await callModernTool(server, {
      name: "apply_signature", args, capabilities: BOTH, answer: () => ({ action: "accept", content: { confirm: true } }),
    });
    expect(first.result.isError).not.toBe(true);
    await fs.rm(path.join(stateRoot, "signed.pdf"));
    const asked = server.inbound.filter(message => message.result?.resultType === "input_required").at(-1);
    const resent = await server.request("tools/call", {
      name: "apply_signature", arguments: args, _meta: modernMeta(BOTH),
      inputResponses: { confirm_signature: { action: "accept", content: { confirm: true } } },
      requestState: asked.result.requestState,
    });
    expect(resent.result.resultType).toBe("input_required");
    expect(await exists(path.join(stateRoot, "signed.pdf"))).toBe(false);
  });

  it("still requires the intent record: a confirmation never replaces it", async () => {
    await start();
    await discover(BOTH);
    await createSignature(BOTH);
    const { user_intent_statement: _omitted, ...args } = signArgs();
    const { result } = await callModernTool(server, {
      name: "apply_signature", args, capabilities: BOTH, answer: () => { throw new Error("must not ask"); },
    });
    expect(result.isError).toBe(true);
    expect(await exists(path.join(stateRoot, "signed.pdf"))).toBe(false);
  });

  it("signs as before for a client without elicitation", async () => {
    await start();
    await discover(NONE);
    await createSignature(NONE);
    const { result, rounds } = await callModernTool(server, {
      name: "apply_signature", args: signArgs(), capabilities: NONE, answer: () => { throw new Error("must not ask"); },
    });
    expect(rounds).toHaveLength(1);
    expect(result.isError).not.toBe(true);
  });

  it("asks before preparing a signing packet and writes nothing on decline", async () => {
    await start();
    await discover(BOTH);
    const args = {
      pdf_path: path.join(stateRoot, "form.pdf"),
      output_path: path.join(stateRoot, "packet.pdf"),
      signature_locations: [{ label: "Signature (Applicant)", page: 1, x: 100, y: 600, width: 150, height: 36 }],
    };
    const asked = [];
    const declined = await callModernTool(server, {
      name: "prepare_signing_packet", args, capabilities: BOTH,
      answer: (key, request) => { asked.push(request.params.message); return { action: "decline" }; },
    });
    expect(asked[0]).toContain('"Signature (Applicant)" on page 1');
    expect(asked[0]).toContain("No signature is applied");
    expect(declined.result.structuredContent.error.code).toBe("SIGNING_PACKET_NOT_CONFIRMED");
    expect(await exists(args.output_path)).toBe(false);
    const accepted = await callModernTool(server, {
      name: "prepare_signing_packet", args, capabilities: BOTH, answer: () => ({ action: "accept", content: { confirm: true } }),
    });
    expect(accepted.result.isError).not.toBe(true);
    expect(await exists(args.output_path)).toBe(true);
  });

  it("signs nothing on a 2025-era connection when the client errors or answers outside the form", async () => {
    await start();
    const replies = [
      { error: { code: -32000, message: "User rejected" } },
      { result: { action: "accept", content: {} } },
      { result: { action: "accept", content: { confirm: "no" } } },
      { error: { code: -32601, message: "Method not found" } },
    ];
    let index = 0;
    server.setServerRequestHandler(() => replies[index]);
    await legacyInitialize(server, FORM_ONLY);
    await server.request("tools/call", { name: "create_signature", arguments: { name: "Test Signer", display_name: "Test Signer" } });
    for (; index < replies.length; index += 1) {
      const signed = await server.request("tools/call", { name: "apply_signature", arguments: signArgs() });
      expect(signed.result.structuredContent?.error?.code, JSON.stringify(replies[index])).toBe("SIGNATURE_NOT_CONFIRMED");
      expect(await exists(path.join(stateRoot, "signed.pdf"))).toBe(false);
    }
  });

  it("asks over a 2025-era connection too, and a form-only client gets no URL question", async () => {
    await start();
    const requests = [];
    server.setServerRequestHandler(message => {
      requests.push(message);
      return { result: { action: "decline" } };
    });
    await legacyInitialize(server, FORM_ONLY);
    const created = await server.request("tools/call", { name: "create_signature", arguments: { name: "Test Signer", display_name: "Test Signer" } });
    expect(created.result.isError).not.toBe(true);
    const signed = await server.request("tools/call", { name: "apply_signature", arguments: signArgs() });
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("elicitation/create");
    expect(signed.result.structuredContent.error.code).toBe("SIGNATURE_NOT_CONFIRMED");
    // Form-only: a locked PDF keeps today's message and asks nothing.
    const locked = await server.request("tools/call", { name: "fill_pdf", arguments: fillArgs("locked-out.pdf", "locked.pdf") });
    expect(requests).toHaveLength(1);
    expect(locked.result.isError).toBe(true);
  });
});

describe("the session's era decides how capabilities are read", () => {
  it("asks on a 2025 session even when a request carries a modern capabilities key without elicitation", async () => {
    await start();
    const requests = [];
    server.setServerRequestHandler(message => {
      requests.push(message);
      return { result: { action: "decline" } };
    });
    await legacyInitialize(server, FORM_ONLY);
    const { target, before } = await seedExistingOutput();
    const bytes = await fs.readFile(target);
    const response = await server.request("tools/call", {
      name: "fill_pdf",
      arguments: { ...fillArgs("out.pdf"), expected_output_identity: { canonical_path: target, size_bytes: bytes.length, sha256: sha256(bytes) } },
      _meta: { "io.modelcontextprotocol/clientCapabilities": {} },
    });
    expect(requests.map(message => message.method)).toEqual(["elicitation/create"]);
    expect(response.result.structuredContent.error.code).toBe("OUTPUT_REPLACEMENT_NOT_CONFIRMED");
    expect(await fileSha(target)).toBe(before);
  });
});

describe("unattended clients (declare elicitation, cancel everything)", () => {
  it("signs, prepares and replaces nothing, and each refusal names the operator's fix", async () => {
    await start();
    await discover(BOTH);
    const cancelAll = () => ({ action: "cancel" });
    const { result: created } = await callModernTool(server, {
      name: "create_signature", args: { name: "Test Signer", display_name: "Test Signer" }, capabilities: BOTH, answer: cancelAll,
    });
    expect(created.isError).not.toBe(true);
    const { target, before } = await seedExistingOutput();
    const form = path.join(stateRoot, "form.pdf");
    const formBefore = await fileSha(form);
    const cases = [
      ["apply_signature", {
        pdf_path: form, output_path: path.join(stateRoot, "signed.pdf"), signature_name: "Test Signer",
        page: 1, x: 100, y: 600, width: 150, height: 36,
        user_intent_statement: "I, Test Signer, intend to sign this synthetic test form.",
        user_confirmed_at: new Date().toISOString(),
      }, "SIGNATURE_NOT_CONFIRMED"],
      ["prepare_signing_packet", {
        pdf_path: form, output_path: path.join(stateRoot, "packet.pdf"),
        signature_locations: [{ page: 1, x: 100, y: 600, width: 150, height: 36 }],
      }, "SIGNING_PACKET_NOT_CONFIRMED"],
      ["fill_pdf", fillArgs("out.pdf"), "OUTPUT_REPLACEMENT_NOT_CONFIRMED"],
    ];
    for (const [name, args, code] of cases) {
      const { result } = await callModernTool(server, { name, args, capabilities: BOTH, answer: cancelAll });
      expect(result.structuredContent.error.code, name).toBe(code);
      expect(resultText(result), name).toContain("answer the question with an Elicitation hook (see Automation in the PDF Tools README)");
    }
    expect(await exists(path.join(stateRoot, "signed.pdf"))).toBe(false);
    expect(await exists(path.join(stateRoot, "packet.pdf"))).toBe(false);
    expect(await exists(path.join(stateRoot, "out (2).pdf"))).toBe(false);
    expect(await fileSha(target)).toBe(before);
    expect(await fileSha(form)).toBe(formBefore);
  });

  it("does not add the operator hint to a person's explicit decline", async () => {
    await start();
    await discover(BOTH);
    await seedExistingOutput();
    const { result } = await callModernTool(server, { name: "fill_pdf", args: fillArgs("out.pdf"), capabilities: BOTH, answer: () => ({ action: "decline" }) });
    expect(resultText(result)).not.toContain("Elicitation hook");
  });
});

describe("password entry (URL mode)", () => {
  it("unlock_pdf hands the client a one-time link and returns the unlocked status", async () => {
    await start();
    await discover(BOTH);
    const links = [];
    const { result, rounds } = await callModernTool(server, {
      name: "unlock_pdf", args: { pdf_path: path.join(stateRoot, "locked.pdf") }, capabilities: BOTH,
      answer: async (key, request) => {
        expect(key).toBe("enter_password");
        expect(request.params.mode).toBe("url");
        links.push(request.params.url);
        const page = await enterPasswordOnPage(request.params.url, PASSWORD);
        expect(page.unlockStatus).toBe(200);
        return { action: "accept" };
      },
    });
    const url = new URL(links[0]);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.hash).toMatch(/^#launch=[0-9a-f]{64}$/);
    expect(JSON.parse(resultText(result)).status).toBe("unlocked");
    // The launch code is spent once the page has used it.
    expect((await enterPasswordOnPage(links[0], PASSWORD)).claimStatus).toBe(403);
    const transcript = JSON.stringify(rounds);
    expect(transcript).not.toContain(PASSWORD);
    expect(server.stderr.join("")).not.toContain(PASSWORD);
    expect(server.stderr.join("")).not.toContain(url.hash.slice(8));
  });

  it("fill_pdf on a locked PDF asks for the password, then fills and keeps the protection", async () => {
    await start();
    await discover(BOTH);
    const { result, rounds } = await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("locked-filled.pdf", "locked.pdf"), capabilities: BOTH,
      answer: async (_key, request) => {
        await enterPasswordOnPage(request.params.url, PASSWORD);
        return { action: "accept" };
      },
    });
    expect(result.isError).not.toBe(true);
    const output = await fs.readFile(path.join(stateRoot, "locked-filled.pdf"), "latin1");
    expect(output).toContain("/Encrypt");
    expect(JSON.stringify(rounds)).not.toContain(PASSWORD);
  }, 30_000);

  for (const action of ["decline", "cancel"]) {
    it(`fill_pdf stays locked and writes nothing on ${action}`, async () => {
      await start();
      await discover(BOTH);
      const { result } = await callModernTool(server, {
        name: "fill_pdf", args: fillArgs("locked-filled.pdf", "locked.pdf"), capabilities: BOTH, answer: () => ({ action }),
      });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain(action === "decline" ? "declined" : "cancelled");
      expect(await exists(path.join(stateRoot, "locked-filled.pdf"))).toBe(false);
      const status = await callModernTool(server, {
        name: "get_pdf_unlock_status", args: { pdf_path: path.join(stateRoot, "locked.pdf") }, capabilities: BOTH,
        answer: () => { throw new Error("must not ask"); },
      });
      expect(JSON.parse(resultText(status.result)).status).toBe("locked");
    });
  }

  it("stops waiting when the password is not entered in time", async () => {
    await start({ PDF_TOOLS_ELICITATION_UNLOCK_WAIT_MS: "1000" });
    await discover(BOTH);
    const started = Date.now();
    const { result } = await callModernTool(server, {
      name: "fill_pdf", args: fillArgs("locked-filled.pdf", "locked.pdf"), capabilities: BOTH, answer: () => ({ action: "accept" }),
    });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("still locked");
    expect(await exists(path.join(stateRoot, "locked-filled.pdf"))).toBe(false);
  });

  it("unlock_pdf reports a declined entry and cancels the page", async () => {
    await start();
    await discover(BOTH);
    let link;
    const { result } = await callModernTool(server, {
      name: "unlock_pdf", args: { pdf_path: path.join(stateRoot, "locked.pdf") }, capabilities: BOTH,
      answer: (_key, request) => { link = request.params.url; return { action: "decline" }; },
    });
    expect(JSON.parse(resultText(result))).toEqual({ status: "locked", password_entry: "decline" });
    expect((await enterPasswordOnPage(link, PASSWORD)).claimStatus).toBe(403);
  });

  it("logs the client's declared capabilities once, without paths or secrets", async () => {
    await start();
    await discover(BOTH);
    await callModernTool(server, {
      name: "get_pdf_unlock_status", args: { pdf_path: path.join(stateRoot, "locked.pdf") }, capabilities: BOTH,
      answer: () => { throw new Error("must not ask"); },
    });
    const lines = server.stderr.join("").split("\n").filter(line => line.includes("Client capabilities"));
    expect(lines).toEqual(["[PDF Tools] Client capabilities: era=modern elicitation=form,url tasks=no"]);
  });
});

afterAll(() => {});
