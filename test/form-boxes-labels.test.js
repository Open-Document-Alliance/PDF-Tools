// How detect_form_boxes names its boxes. Claude matches answers to boxes by
// label, so a label that is only a line number, a format hint or an option
// word is completed from the print around it (bead 17j1). Only the label
// changes: each box keeps the kind its nearest print gave it.
import { describe, expect, it } from "vitest";
import { detectPageAnswerBoxes } from "../server/form-boxes.js";

const word = (text, x, y, width, height = 7) => ({ text, x, y, width, height });
const h = (x1, x2, y) => ({ orientation: "horizontal", x1, y1: y, x2, y2: y });
const v = (x, y1, y2) => ({ orientation: "vertical", x1: x, y1, x2: x, y2 });
const rect = (x, y, width, height, verb = "stroke") => ({ x, y, width, height, verb });
const comb = (x, y, cells, side = 14) => Array.from({ length: cells }, (_, index) => rect(x + index * side, y, side, side));

describe("line numbers", () => {
  it("names an answer line by the question its line number stands for", () => {
    // W-4 style: "A  Enter "1" for yourself . . . . A ____"
    const boxes = detectPageAnswerBoxes({
      text: [word("A", 42, 100, 6), word("Enter “1” for yourself if no one else can claim you", 56, 100, 200), word("A", 520, 100, 6)],
      segments: [h(535, 570, 107)],
    });
    expect(boxes).toEqual([expect.objectContaining({ line: true, label: "A Enter “1” for yourself if no one else can claim you" })]);
  });

  it("takes a question that wraps from the line above, without its page reference", () => {
    const boxes = detectPageAnswerBoxes({
      text: [
        word("12", 42, 90, 8), word("Mortgage interest paid to banks,", 56, 90, 120),
        word("etc. (see page E-2)", 56, 100, 70), word("12", 520, 100, 8),
      ],
      segments: [h(535, 590, 107)],
    });
    expect(boxes).toEqual([expect.objectContaining({ label: "12 Mortgage interest paid to banks, etc" })]);
  });

  it("does not take a line number the question names for the line's own", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("g Add lines 28b, 28e, and", 56, 100, 100), word("28f", 160, 100, 12), word("28f", 42, 88, 12), word("f Section 291 amount", 56, 88, 90)],
      segments: [h(535, 590, 107)],
    });
    expect(boxes[0].label).not.toMatch(/Section 291/);
  });

  it("keeps the kind the line number gave, whatever the question says", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("7", 42, 100, 6), word("Enter the date you moved in", 56, 100, 100), word("7", 520, 100, 6)],
      segments: [h(535, 590, 107)],
    });
    expect(boxes).toEqual([expect.objectContaining({ kind: "text", label: "7 Enter the date you moved in" })]);
  });
});

describe("captions", () => {
  it("reads a caption above a box as its whole line, with its question number", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("3", 16, 86, 7), word("Applicant’s full name", 42, 86, 110)],
      rects: [rect(16, 100, 300, 18)],
    });
    expect(boxes).toEqual([expect.objectContaining({ kind: "text", label: "3 Applicant’s full name" })]);
  });

  it("reads a caption beside a box that runs on to a second line", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Name on", 43, 100, 49, 9), word("card", 43, 110, 23, 9)],
      rects: [rect(105, 98, 300, 22)],
    });
    expect(boxes).toEqual([expect.objectContaining({ label: "Name on card" })]);
  });

  it("names a date comb by the caption before its format hint", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Your date of birth", 46, 90, 67), word("DD MM YYYY", 117, 90, 50)],
      rects: [...comb(117, 100, 2), ...comb(150, 100, 2), ...comb(183, 100, 4)],
    });
    const labels = boxes.filter(box => box.kind === "comb").map(box => box.label);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(label).toMatch(/^Your date of birth/);
  });

  it("names the second row of a comb grid after the first", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Surname", 40, 86, 40)],
      rects: [...comb(40, 100, 10), ...comb(40, 114, 10)],
    });
    expect(boxes.filter(box => box.kind === "comb").map(box => box.label)).toEqual(["Surname", "Surname"]);
  });
});

describe("options", () => {
  it("names an option by the question printed in the top-left of its cell", () => {
    const boxes = detectPageAnswerBoxes({
      text: [
        word("9. MARITAL STATUS AT TIME OF DEATH", 167, 111, 117, 6),
        word("☐ Married", 168, 120, 30, 6), word("☐ Widowed", 240, 120, 32, 6),
      ],
      segments: [h(165, 330, 109), h(165, 330, 140), v(165, 109, 140), v(330, 109, 140)],
    });
    expect(boxes.filter(box => box.kind === "checkbox").sort((left, right) => left.x - right.x).map(box => box.label))
      .toEqual(["9. MARITAL STATUS AT TIME OF DEATH: Married", "9. MARITAL STATUS AT TIME OF DEATH: Widowed"]);
  });

  it("names an option by the question printed just before it on its line", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("7g. INSIDE CITY LIMITS?", 428, 98, 71, 6), word("☐ Yes", 506, 98, 16, 6), word("☐ No", 528, 98, 14, 6)],
    });
    expect(boxes.sort((left, right) => left.x - right.x).map(box => box.label)).toEqual(["7g. INSIDE CITY LIMITS?: Yes", "7g. INSIDE CITY LIMITS?: No"]);
  });

  it("does not take another field's words, or a letter marking the option, for its question", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("in the next column", 131, 100, 72, 8), word("d", 210, 100, 4, 8), word("☐ Shipping income", 218, 100, 60, 8)],
    });
    expect(boxes.map(box => box.label)).toEqual(["Shipping income"]);
  });
});

describe("table headings", () => {
  it("names a column by every line of a heading printed above it without a rule", () => {
    const text = [
      word("(e) Depreciation", 300, 70, 60, 7),
      word("allowed or allowable", 300, 78, 70, 7),
      word("since acquisition", 300, 86, 60, 7),
    ];
    const rows = [100, 114, 128, 142];
    const segments = [...rows.map(y => h(300, 380, y)), v(300, 100, 142), v(380, 100, 142)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box.label).toBe("(e) Depreciation allowed or allowable since acquisition");
  });
});
