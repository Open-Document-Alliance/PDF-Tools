// detect_form_boxes reads more printed evidence per page than layout
// extraction keeps (FORM_BOX_EVIDENCE_LIMITS), because a dense form prints
// more boxes than that and a box cut off by the cap is never seen. These
// pages are the worst shapes for the detector's cost: thousands of short
// rules that do not merge, and thousands of ruled cells.
import { describe, expect, it } from "vitest";
import { FORM_BOX_EVIDENCE_LIMITS, detectPageAnswerBoxes } from "../server/form-boxes.js";

let seed = 7;
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

describe("detect_form_boxes on dense pages", () => {
  it("reads more evidence than layout extraction keeps", () => {
    expect(FORM_BOX_EVIDENCE_LIMITS).toEqual({ rectLimit: 4096, segmentLimit: 8192 });
  });

  it("finishes a page of the maximum number of scattered short rules in a few seconds", () => {
    const segments = Array.from({ length: FORM_BOX_EVIDENCE_LIMITS.segmentLimit }, (_, index) => {
      const x = random() * 560;
      const y = random() * 760;
      const length = 5 + random() * 100;
      return index % 2
        ? { orientation: "horizontal", x1: x, y1: y, x2: x + length, y2: y }
        : { orientation: "vertical", x1: x, y1: y, x2: x, y2: y + length };
    });
    const started = performance.now();
    detectPageAnswerBoxes({ text: [{ text: "Name", x: 20, y: 10, width: 20, height: 6 }], segments, pageWidth: 612 });
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it("finishes a page of the maximum number of ruled cells in a few seconds", () => {
    const rects = [];
    for (let row = 0; row < 64; row += 1) {
      for (let column = 0; column < 64; column += 1) rects.push({ x: 20 + column * 8.7, y: 20 + row * 11.8, width: 8, height: 11, verb: "stroke" });
    }
    const started = performance.now();
    detectPageAnswerBoxes({ text: [], rects: rects.slice(0, FORM_BOX_EVIDENCE_LIMITS.rectLimit), pageWidth: 612 });
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);
});
