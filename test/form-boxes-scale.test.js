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

  it("lines up a long open-edge column in a few seconds when its marker is on the last row", () => {
    // A table without outer edges whose line number is printed on its last
    // row: every row above takes its start from the row below it, so this is
    // the order that costs most if the rows are aligned one pass at a time.
    const rows = 1600;
    const line = (x1, x2, y) => ({ orientation: "horizontal", x1, y1: y, x2, y2: y });
    const rule = (x, y1, y2) => ({ orientation: "vertical", x1: x, y1, x2: x, y2 });
    const bottom = 40 + rows * 10;
    const segments = [line(50, 310, 20), line(50, 310, 40)];
    for (let row = 1; row <= rows; row += 1) segments.push(line(50, 310, 40 + row * 10));
    for (const x of [110, 180, 250]) segments.push(rule(x, 20, bottom));
    const text = [
      { text: "(b) Date", x: 112, y: 21, width: 60, height: 6 },
      { text: "(c) Cost", x: 182, y: 21, width: 60, height: 6 },
      { text: "2", x: 52, y: bottom - 9, width: 4, height: 7 },
    ];
    const started = performance.now();
    const boxes = detectPageAnswerBoxes({ segments, text, pageWidth: 400, pageHeight: bottom + 40 });
    expect(performance.now() - started).toBeLessThan(10_000);
    const firstColumn = boxes.filter(box => box.x < 110);
    expect(firstColumn).toHaveLength(rows);
    expect(new Set(firstColumn.map(box => box.x))).toEqual(new Set([firstColumn.at(-1).x]));
  }, 60_000);
});
