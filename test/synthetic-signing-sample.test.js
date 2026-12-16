import { readFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { buildSyntheticSigningSample, SAMPLE_PATH } from "../docs/examples/make-synthetic-signing-sample.mjs";

describe("docs/examples/synthetic-signing-sample.pdf", () => {
  it("is exactly what its generator builds", async () => {
    const committed = readFileSync(SAMPLE_PATH);
    expect(Buffer.from(await buildSyntheticSigningSample()).equals(committed)).toBe(true);
  });

  it("is one unsigned page with no form fields, titled as a synthetic sample", async () => {
    const document = await PDFDocument.load(readFileSync(SAMPLE_PATH), { updateMetadata: false });
    expect(document.getPageCount()).toBe(1);
    expect(document.getForm().getFields()).toHaveLength(0);
    expect(document.getTitle()).toBe("Synthetic Sample Services Agreement");
    expect(readFileSync(SAMPLE_PATH).includes("/Sig")).toBe(false);
  });
});
