// detect_form_boxes measured on a fixed set of public flat forms with
// hand-annotated answer boxes (test/fixtures/eval/flat-forms). Eleven forms
// were used to tune the detector. The held-out sets (the original four, three
// picked before the table work, three after its review, and three for the
// label work) have each been measured, and are now seen; their floors rise
// only on a clean gain on a new held-out set. A drop below the recorded
// figures fails here.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { labelAgreement, matchBoxes, precisionRecall } from "./flat-form-scoring.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SET_ROOT = path.join(REPO_ROOT, "test/fixtures/eval/flat-forms");
const manifest = JSON.parse(await fs.readFile(path.join(SET_ROOT, "manifest.json"), "utf8"));

describe("detect_form_boxes on the public flat-form set", () => {
  let client;
  let transport;
  const results = new Map();

  beforeAll(async () => {
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: SET_ROOT },
      stderr: "pipe",
    });
    client = new Client({ name: "flat-form-eval", version: "1.0.0" });
    await client.connect(transport);
    for (const form of manifest.forms) {
      const result = await client.callTool({
        name: "detect_form_boxes",
        arguments: { pdf_path: path.join(SET_ROOT, "forms", form.file), max_pages: form.pages },
      });
      results.set(form.file, result);
    }
  }, 480_000);

  afterAll(async () => {
    await client?.close();
    await transport?.close();
  });

  it("uses the recorded files", async () => {
    for (const form of manifest.forms) {
      const bytes = await fs.readFile(path.join(SET_ROOT, "forms", form.file));
      expect(createHash("sha256").update(bytes).digest("hex"), form.file).toBe(form.sha256);
    }
  });

  async function score(set) {
    return precisionRecall(await matched(set));
  }

  async function matched(set) {
    const scored = [];
    for (const form of manifest.forms.filter(entry => entry.set === set)) {
      const truth = JSON.parse(await fs.readFile(path.join(SET_ROOT, "truth", form.truth), "utf8"));
      const result = results.get(form.file);
      expect(result.isError, form.file).toBeFalsy();
      // Pages with nothing to fill are scored too: every box found there is
      // a false one. Pages left unannotated (beyond the protocol's two-page
      // cap) have no truth and are not scored.
      const scoredPages = [...truth.pages_annotated, ...(truth.pages_without_answers ?? [])];
      const found = result.structuredContent.boxes.filter(box => scoredPages.includes(box.page));
      scored.push(matchBoxes(truth.boxes, found));
    }
    return scored;
  }

  it.each(Object.keys(manifest.floors))("stays at or above its recorded floor on the %s forms", async set => {
    const measured = await score(set);
    const floor = manifest.floors[set];
    expect(measured.precision, `${set} precision ${measured.precision.toFixed(3)}`).toBeGreaterThanOrEqual(floor.precision);
    expect(measured.recall, `${set} recall ${measured.recall.toFixed(3)}`).toBeGreaterThanOrEqual(floor.recall);
  });

  // Claude matches answers to boxes by their labels, so how much of each
  // hand-written label a matched box's label carries is scored too.
  it.each(Object.keys(manifest.label_floors ?? {}))("names its boxes at or above the recorded label floor on the %s forms", async set => {
    const agreement = labelAgreement(await matched(set));
    expect(agreement.mean, `${set} label score ${agreement.mean.toFixed(3)}`).toBeGreaterThanOrEqual(manifest.label_floors[set]);
  });

  // And how much of each matched box's label belongs to its answer: a label
  // that carries another question's words is worse than a short one.
  it.each(Object.keys(manifest.label_precision_floors ?? {}))("names its boxes at least as precisely as master on the %s forms", async set => {
    const agreement = labelAgreement(await matched(set));
    expect(agreement.precision.mean, `${set} label precision ${agreement.precision.mean.toFixed(3)}`)
      .toBeGreaterThanOrEqual(manifest.label_precision_floors[set]);
  });

  it("returns no boxes on a scanned form and says to place items from a render", () => {
    for (const form of manifest.forms.filter(entry => entry.set === "scanned")) {
      const result = results.get(form.file);
      expect(result.isError, form.file).toBeFalsy();
      expect(result.structuredContent.boxes).toEqual([]);
      expect(result.content[0].text).toMatch(/looks scanned/);
    }
  });

  it("rests on ground truth that a second, independent annotation agrees with", async () => {
    for (const file of manifest.second_annotation.files) {
      const first = JSON.parse(await fs.readFile(path.join(SET_ROOT, "truth", file), "utf8"));
      const second = JSON.parse(await fs.readFile(path.join(SET_ROOT, "truth-second", file), "utf8"));
      const agreement = matchBoxes(first.boxes, second.boxes);
      const f1 = (2 * agreement.matches.length) / (first.boxes.length + second.boxes.length);
      expect(f1, file).toBeGreaterThanOrEqual(manifest.second_annotation.min_f1);
    }
  });
});
