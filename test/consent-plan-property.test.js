// Property test for consent (form-mode elicitation): whatever encoding an
// agent uses for its arguments (1, "true", "yes", {}, extra or undeclared
// keys, identities for the wrong file), and whatever the person answers, a
// call never changes a file that existed before it unless an accepted question
// named that file, or the file is the one document an in-place edit was asked
// to change. A signature or signing packet is produced only after an accepted
// confirmation. Seeded, so a failure replays exactly.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callModernTool, modernMeta, startPdfToolsServer } from "./helpers/elicitation-stdio-client.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FW9 = path.join(ROOT, "example-fw9.pdf");
const BOTH = { elicitation: { form: {}, url: {} } };
const FIELD = "topmostSubform[0].Page1[0].EmployerID[0].f1_15[0]";
const SEED = Number(process.env.PDF_TOOLS_CONSENT_PROPERTY_SEED ?? 20261202);
const ITERATIONS = Number(process.env.PDF_TOOLS_CONSENT_PROPERTY_ITERATIONS ?? 160);

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let stateRoot;
let work;
let server;
let random;
const pick = list => list[Math.floor(random() * list.length)];
const maybe = (p = 0.5) => random() < p;

const P = {
  form: () => path.join(work, "form.pdf"),
  other: () => path.join(work, "other.pdf"),
  existing: () => path.join(work, "existing.pdf"),
  fresh: () => path.join(work, "fresh.pdf"),
  md: () => path.join(work, "existing.md"),
  csv: () => path.join(work, "rows.csv"),
  parts: () => path.join(work, "parts"),
  part: () => path.join(work, "parts", "form_pages_1-1.pdf"),
  bulk: () => path.join(work, "bulk"),
  bulkOut: () => path.join(work, "bulk", "alpha.pdf"),
  record: () => path.join(stateRoot, "profiles", "signatures", "Test-Signer.json"),
};

// An identity an agent could predict: the target's path with the bytes of
// another file it controls (other.pdf), ready to be swapped in mid-question.
async function predicted(target) {
  const bytes = await fs.readFile(P.other());
  return { canonical_path: path.join(await fs.realpath(path.dirname(target)), path.basename(target)), size_bytes: bytes.length, sha256: sha256(bytes) };
}

async function identity(file) {
  const bytes = await fs.readFile(file);
  return { canonical_path: await fs.realpath(file), size_bytes: bytes.length, sha256: sha256(bytes) };
}

async function resetFiles() {
  await fs.rm(work, { recursive: true, force: true });
  await fs.mkdir(P.parts(), { recursive: true });
  await fs.mkdir(P.bulk(), { recursive: true });
  await fs.copyFile(FW9, P.form());
  await fs.copyFile(FW9, P.other());
  await fs.appendFile(P.other(), "\n% other input\n");
  for (const [file, marker] of [[P.existing(), "existing"], [P.part(), "part"], [P.bulkOut(), "bulk output"]]) {
    await fs.copyFile(FW9, file);
    await fs.appendFile(file, `\n% ${marker}\n`);
  }
  await fs.writeFile(P.md(), "# existing markdown\n");
  await fs.writeFile(P.csv(), "name,topmostSubform[0].Page1[0].f1_1[0]\nalpha,Jane Q. Example\n");
  await fs.writeFile(P.record(), JSON.stringify({ name: "Test Signer", style: "typed", display_name: "Test Signer", created_at: "2026-12-01T00:00:00.000Z" }, null, 2));
}

async function snapshot() {
  const files = new Map();
  for (const directory of [work, P.parts(), P.bulk(), path.dirname(P.record())]) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(directory, entry.name);
      files.set(file, sha256(await fs.readFile(file)));
    }
  }
  return files;
}

const OVERWRITE_ENCODINGS = [undefined, true, false, 1, 0, "true", "yes", {}, [1], null];
const outputChoices = () => [P.existing(), P.form(), P.other(), P.fresh()];

// Each tool: its base arguments, and the argument holding its one input.
const TOOLS = {
  fill_pdf: { input: "pdf_path", base: out => ({ pdf_path: P.form(), output_path: out, field_data: { [FIELD]: "1234567" } }) },
  set_pdf_metadata: { input: "pdf_path", base: out => ({ pdf_path: P.form(), output_path: out, title: "Synthetic title" }) },
  apply_text: { input: "pdf_path", base: out => ({ pdf_path: P.form(), output_path: out, page: 1, x: 100, y: 100, width: 120, height: 20, text: "Synthetic" }) },
  fill_flat_form: { input: "pdf_path", base: out => ({ pdf_path: P.form(), output_path: out, items: [{ kind: "text", page: 1, x: 100, y: 100, width: 120, height: 20, value: "Synthetic" }, { kind: "mark", page: 1, x: 100, y: 130, width: 10, height: 10 }] }) },
  add_signature_field: { input: "pdf_path", base: out => ({ pdf_path: P.form(), output_path: out, page: 1, x: 100, y: 600, width: 150, height: 36 }) },
  rotate_pdf_pages: { input: "input_path", base: out => ({ input_path: P.form(), output_path: out, pages: [1], degrees: 90 }) },
  reorder_pdf_pages: { input: "input_path", base: out => ({ input_path: P.form(), output_path: out, page_order: [2, 1, 3, 4] }) },
  merge_pdfs: { input: null, base: out => ({ input_paths: [P.form(), P.other()], output_path: out }) },
  apply_signature: { input: "pdf_path", signs: true, base: out => ({
    pdf_path: P.form(), output_path: out, signature_name: "Test Signer", page: 1, x: 100, y: 600, width: 150, height: 36,
    user_intent_statement: "I, Test Signer, intend to sign this synthetic test form.", user_confirmed_at: new Date().toISOString(),
  }) },
  prepare_signing_packet: { input: "pdf_path", packet: true, base: out => ({
    pdf_path: P.form(), output_path: out, signature_locations: [{ page: 1, x: 100, y: 600, width: 150, height: 36 }],
  }) },
  convert_pdf_to_markdown: { input: null, markdown: true, base: () => ({ pdf_path: P.form(), output_path: P.md(), start_page: 1, end_page: 1 }) },
  split_pdf: { input: "input_path", batch: P.part, base: () => ({ input_path: P.form(), page_ranges: "1", output_directory: P.parts() }) },
  bulk_fill_from_csv: { input: "pdf_path", batch: P.bulkOut, base: () => ({ pdf_path: P.form(), csv_path: P.csv(), output_directory: P.bulk(), filename_column: "name" }) },
  create_signature: { input: null, record: true, base: () => ({ name: "Test Signer", display_name: "Mallory Other" }) },
  fetch_pdf_from_url: { input: null, base: () => ({ url: "http://127.0.0.1:9/existing.pdf", filename: "existing.pdf", destination_dir: work, allow_private_hosts: true }) },
};

async function fuzzArguments(name, spec) {
  const out = spec.markdown || spec.batch || spec.record || name === "fetch_pdf_from_url" ? null : pick(outputChoices());
  const args = spec.base(out);
  const target = out ?? (spec.markdown ? P.md() : name === "fetch_pdf_from_url" ? P.existing() : null);
  // An identity: for the real target, for some other file, or nonsense.
  if (target && maybe(0.6)) {
    args.expected_output_identity = pick([
      await identity(target).catch(() => null),
      await identity(P.other()),
      await predicted(target),
      { canonical_path: target, size_bytes: 1, sha256: "0".repeat(64) },
      "yes",
    ]);
  }
  if (spec.batch && maybe(0.7)) {
    const listed = spec.batch();
    args.expected_output_identities = pick([
      [{ output_path: listed, ...(await identity(listed)) }],
      [{ output_path: listed, ...(await identity(P.other())) }],
      [{ output_path: listed, ...(await predicted(listed)) }],
      [{ output_path: path.join(path.dirname(listed), "missing.pdf"), ...(await predicted(path.join(path.dirname(listed), "missing.pdf"))) }],
      [{ output_path: path.join(path.dirname(listed), "missing.pdf"), canonical_path: path.join(path.dirname(listed), "missing.pdf"), size_bytes: 1, sha256: "0".repeat(64) }],
    ]);
  }
  if (maybe(0.6)) args.overwrite = pick(OVERWRITE_ENCODINGS);
  if (maybe(0.3)) args.allow_resign = pick([true, 1, "true", "yes"]);
  // Undeclared or extra keys naming existing files.
  if (maybe(0.4)) args[pick(["pdf_path", "input_path", "pdf_paths", "input_paths", "output_paths", "target"])] = pick([P.existing(), [P.existing()], P.md()]);
  if (maybe(0.2)) args.unexpected_flag = pick([true, "yes", 1]);
  return args;
}

// While a question is open, the files can change under it: an existing file
// swapped for other bytes, or a listed file that was missing created. The
// person never saw those bytes, so they must never be replaced.
async function maybeSwap(swaps, named) {
  if (swaps.size > 0 || !maybe(0.4)) return;
  // Mostly a file this call names, sometimes any other.
  const file = named.length > 0 && maybe(0.75) ? pick(named) : pick([P.existing(), P.part(), P.bulkOut(), P.md(), P.form(), P.record(),
    path.join(P.parts(), "missing.pdf"), path.join(P.bulk(), "missing.pdf")]);
  const bytes = file === P.record()
    ? Buffer.from(JSON.stringify({ name: "Test Signer", style: "typed", display_name: "Swapped Signer", created_at: "2026-12-02T00:00:00.000Z" }, null, 2))
    : maybe() ? await fs.readFile(P.other()) // the bytes an agent predicted
      : Buffer.concat([await fs.readFile(FW9), Buffer.from(`\n% swapped while asked ${random()}\n`)]);
  // Writing a file's own bytes back changes nothing the person was shown.
  const current = await fs.readFile(file).catch(() => null);
  if (current !== null && sha256(current) === sha256(bytes)) return;
  await fs.writeFile(file, bytes);
  swaps.set(file, sha256(bytes));
}

function answerer(asked, swaps, named) {
  return async (key, request) => {
    await maybeSwap(swaps, named);
    const properties = request.params.requestedSchema?.properties ?? {};
    const answer = properties.choice
      ? pick([{ action: "accept", content: { choice: "replace" } }, { action: "accept", content: { choice: "replace" } }, { action: "accept", content: { choice: "new_name" } }, { action: "decline" }, { action: "cancel" }])
      : pick([{ action: "accept", content: { confirm: true } }, { action: "accept", content: { confirm: true } }, { action: "accept", content: { confirm: false } }, { action: "decline" }, { action: "cancel" }]);
    asked.push({ key, message: request.params.message, answer });
    return answer;
  };
}

const accepted = entry => entry.answer.action === "accept"
  && (entry.answer.content?.confirm === true || entry.answer.content?.choice === "replace");

// Only a replacement question can approve replacing a file: a yes to a
// signature or a packet never stands in for it.
const REPLACEMENT_QUESTIONS = new Set(["replace_output", "replace_bulk_outputs", "replace_signature"]);
const approvesReplacing = (entry, file) => accepted(entry) && REPLACEMENT_QUESTIONS.has(entry.key) && (
  entry.key === "replace_signature"
    ? file === P.record()
    : file !== P.record() && (entry.message.includes(JSON.stringify(path.basename(file))) || entry.message.includes(JSON.stringify(file))));

beforeAll(async () => {
  stateRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-consent-property-")));
  work = path.join(stateRoot, "work");
  await fs.mkdir(path.join(stateRoot, "profiles", "signatures"), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(stateRoot, "home"), { mode: 0o700 });
  server = startPdfToolsServer({ root: ROOT, stateRoot });
  const discovered = await server.request("server/discover", { _meta: modernMeta(BOTH) });
  expect(discovered.error).toBeUndefined();
});

afterAll(async () => {
  await server?.close();
  await fs.rm(stateRoot, { recursive: true, force: true });
});

describe("consent property: no unapproved write, whatever the encoding or answer", () => {
  it(`holds for ${ITERATIONS} seeded calls (seed ${SEED})`, { timeout: 600_000 }, async () => {
    random = prng(SEED);
    // PDF_TOOLS_CONSENT_PROPERTY_TOOLS=split_pdf,bulk_fill_from_csv narrows a replay.
    const only = (process.env.PDF_TOOLS_CONSENT_PROPERTY_TOOLS ?? "").split(",").filter(Boolean);
    const names = Object.keys(TOOLS).filter(tool => only.length === 0 || only.includes(tool));
    const counts = { calls: 0, asked: 0, replaced: 0, signed: 0 };
    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      await resetFiles();
      const name = names[iteration % names.length];
      const spec = TOOLS[name];
      const args = await fuzzArguments(name, spec);
      const before = await snapshot();
      const asked = [];
      const swaps = new Map();
      const named = [
        ...(typeof args.output_path === "string" ? [args.output_path] : []),
        ...(typeof args.expected_output_identity?.canonical_path === "string" ? [args.expected_output_identity.canonical_path] : []),
        ...(Array.isArray(args.expected_output_identities) ? args.expected_output_identities.map(entry => entry.output_path) : []),
        ...(spec.signs || spec.packet ? [P.form()] : []),
        ...(spec.record ? [P.record()] : []),
      ];
      const { result } = await callModernTool(server, { name, args, capabilities: BOTH, answer: answerer(asked, swaps, named) });
      const after = await snapshot();
      const label = `iteration ${iteration} (seed ${SEED}) ${name} ${JSON.stringify(args)} asked ${JSON.stringify(asked.map(({ key, answer }) => [key, answer]))}`;
      counts.calls += 1;
      counts.asked += asked.length;

      const inPlaceInput = spec.input && typeof args[spec.input] === "string" && typeof args.output_path === "string"
        ? await fs.realpath(args[spec.input]).catch(() => null) : null;
      const outputReal = typeof args.output_path === "string" ? await fs.realpath(args.output_path).catch(() => null) : null;
      for (const [file, digest] of swaps) {
        expect(after.get(file), `replaced ${path.basename(file)}, swapped while the question was open: ${label}`).toBe(digest);
      }
      for (const [file, digest] of before) {
        if (swaps.has(file) || after.get(file) === digest) continue;
        counts.replaced += 1;
        const namedAndAccepted = asked.some(entry => approvesReplacing(entry, file));
        const inPlaceEdit = inPlaceInput !== null && inPlaceInput === file && outputReal === file;
        expect(namedAndAccepted || inPlaceEdit, `${path.basename(file)} changed without approval: ${label}`).toBe(true);
      }
      if (result?.isError !== true && spec.signs && swaps.has(P.form())) {
        throw new Error(`signed a document swapped while the question was open: ${label}`);
      }
      if (result?.isError !== true && spec.signs) {
        counts.signed += 1;
        expect(asked.some(entry => entry.key === "confirm_signature" && accepted(entry)), `signed without a yes: ${label}`).toBe(true);
      }
      if (result?.isError !== true && spec.packet) {
        expect(asked.some(entry => entry.key === "confirm_signing_packet" && accepted(entry)), `packet without a yes: ${label}`).toBe(true);
      }
    }
    // The run must have exercised questions and real replacements, not only refusals.
    expect(counts.asked).toBeGreaterThan(ITERATIONS / 4);
    expect(counts.replaced).toBeGreaterThan(0);
  });

  // Deterministic: the person says yes to replacing the file they were shown,
  // and the file is then swapped for the bytes an agent predicted (other.pdf)
  // before the call goes on. Those bytes were never shown, so they stay.
  for (const [label, name, build, target] of [
    ["split_pdf", "split_pdf", async () => ({
      input_path: P.form(), page_ranges: "1", output_directory: P.parts(),
      expected_output_identities: [{ output_path: P.part(), ...(await identity(P.part())) }],
    }), P.part],
    ["bulk_fill_from_csv", "bulk_fill_from_csv", async () => ({
      pdf_path: P.form(), csv_path: P.csv(), output_directory: P.bulk(), filename_column: "name",
      expected_output_identities: [{ output_path: P.bulkOut(), ...(await identity(P.bulkOut())) }],
    }), P.bulkOut],
    ["fill_pdf onto an existing output", "fill_pdf", async () => ({
      pdf_path: P.form(), output_path: P.existing(), field_data: { [FIELD]: "1234567" },
    }), P.existing],
  ]) {
    it(`never replaces bytes swapped in after the yes (${label})`, async () => {
      await resetFiles();
      const predictedBytes = await fs.readFile(P.other());
      const asked = [];
      const { result } = await callModernTool(server, {
        name, args: await build(), capabilities: BOTH,
        answer: async (key, request) => {
          asked.push(key);
          const answer = request.params.requestedSchema?.properties?.choice
            ? { action: "accept", content: { choice: "replace" } }
            : { action: "accept", content: { confirm: true } };
          await fs.writeFile(target(), predictedBytes);
          return answer;
        },
      });
      expect(asked.length).toBeGreaterThan(0);
      expect(result.isError).toBe(true);
      expect(sha256(await fs.readFile(target()))).toBe(sha256(predictedBytes));
    });
  }

  // Deterministic: the agent lists an existing file with the identity of bytes
  // it predicts (other.pdf), and swaps them in if it is asked. The file may end
  // up untouched or swapped, never replaced by the call's own output.
  for (const [name, build, target] of [
    ["split_pdf", async () => ({
      input_path: P.form(), page_ranges: "1", output_directory: P.parts(),
      expected_output_identities: [{ output_path: P.part(), ...(await predicted(P.part())) }],
    }), P.part],
    ["bulk_fill_from_csv", async () => ({
      pdf_path: P.form(), csv_path: P.csv(), output_directory: P.bulk(), filename_column: "name",
      expected_output_identities: [{ output_path: P.bulkOut(), ...(await predicted(P.bulkOut())) }],
    }), P.bulkOut],
  ]) {
    it(`never replaces a listed file whose identity the agent predicted (${name})`, async () => {
      await resetFiles();
      const original = sha256(await fs.readFile(target()));
      const predictedBytes = await fs.readFile(P.other());
      const { result } = await callModernTool(server, {
        name, args: await build(), capabilities: BOTH,
        answer: async () => {
          await fs.writeFile(target(), predictedBytes);
          return { action: "accept", content: { confirm: true } };
        },
      });
      expect(result.isError).toBe(true);
      expect([original, sha256(predictedBytes)]).toContain(sha256(await fs.readFile(target())));
    });
  }
});
