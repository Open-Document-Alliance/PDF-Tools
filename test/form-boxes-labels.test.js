// How detect_form_boxes names its boxes. Claude matches answers to boxes by
// label, so a label that is only a line number or a format hint is completed
// from the print around it (bead 17j1). Only the label changes: each box
// keeps the kind its nearest print gave it, and a completed label never
// names another line's question.
import { describe, expect, it } from "vitest";
import { boxConfidence, detectPageAnswerBoxes } from "../server/form-boxes.js";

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

  it("reads the question in the box's own column on a form with two columns of lines", () => {
    // Schedule C 1996: the right column's line number sits 2 pt lower than
    // the number beside its box, and the left column's line runs on the
    // same baseline.
    const boxes = detectPageAnswerBoxes({
      text: [
        word("11", 42, 421.7, 8), word("Commissions and fees", 63, 421.7, 80), word("11", 185, 419.7, 8),
        word("22", 307, 421.7, 8), word("Supplies", 323, 421.7, 30), word("22", 451.5, 419.7, 8),
      ],
      segments: [h(200, 290, 429), h(467, 567, 429)],
    });
    const supplies = boxes.find(box => box.x > 400);
    expect(supplies.label).toMatch(/^22 Supplies/);
    expect(supplies.label).not.toMatch(/Commissions/);
  });

  it("keeps a label that already has its question when the number beside the box has another line's words before it", () => {
    const boxes = detectPageAnswerBoxes({
      text: [
        word("11", 42, 421.7, 8), word("Commissions and fees", 63, 421.7, 80), word("11", 185, 419.7, 8),
        word("22 Supplies (not included in Part III)", 307, 421.7, 130), word("22", 451.5, 419.7, 8),
      ],
      segments: [h(200, 290, 429), h(467, 567, 429)],
    });
    expect(boxes.find(box => box.x > 400).label).toBe("22 Supplies (not included in Part III) 22");
  });

  it("does not take a sidebar heading for a line's question", () => {
    // Schedule A 1996: "Taxes You Paid" printed in the margin, left of line 5.
    const boxes = detectPageAnswerBoxes({
      // The number by the box sits 2 pt above the one in the margin.
      text: [word("Taxes You", 20, 100, 40), word("5", 80, 100, 6), word("State and local income taxes", 92, 100, 110), word("5", 330, 98, 6)],
      segments: [h(345, 420, 107)],
    });
    expect(boxes).toHaveLength(1);
    expect(boxes[0].label).toMatch(/State and local income taxes/);
    expect(boxes[0].label).not.toMatch(/Taxes You/);
    const marginOnly = detectPageAnswerBoxes({
      text: [word("Taxes You", 20, 100, 40), word("5", 80, 100, 6), word("State and local income taxes", 92, 100, 110)],
      segments: [h(345, 420, 107)],
    });
    expect(marginOnly[0].label).not.toMatch(/Taxes You/);
  });

  it("does not read a part's name as a line number", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Totals carried to Part I", 56, 100, 90), word("I", 42, 88, 4), word("Income from employment", 56, 88, 90)],
      segments: [h(200, 290, 107)],
    });
    expect(boxes[0].label).not.toMatch(/Income from employment/);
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

  it("names the second row of a comb grid after the first, keeping the confidence of a box its own print did not name", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Surname", 40, 86, 40)],
      rects: [...comb(40, 100, 10), ...comb(40, 114, 10)],
    });
    const combs = boxes.filter(box => box.kind === "comb").sort((left, right) => left.y - right.y);
    expect(combs.map(box => box.label)).toEqual(["Surname", "Surname"]);
    expect(boxConfidence(combs[1])).toBe(boxConfidence({ ...combs[1], label: "" }));
    expect(boxConfidence(combs[0])).toBe(boxConfidence({ ...combs[0] }));
  });

  it("does not give an unlabelled comb a neighbour's label when their cells differ or print stands between them", () => {
    // FLR(P) style: an account number comb of 8 cells, and below it a sort
    // code comb of narrower cells.
    const differ = detectPageAnswerBoxes({
      text: [word("Account number", 40, 86, 60)],
      rects: [...comb(40, 100, 8), ...comb(40, 118, 6, 12)],
    });
    expect(differ.filter(box => box.kind === "comb" && box.y > 110).map(box => box.label)).toEqual([""]);
    const between = detectPageAnswerBoxes({
      text: [word("Account number", 40, 86, 60), word("of", 184, 104, 8)],
      rects: [...comb(40, 100, 10), ...comb(200, 100, 4)],
    });
    expect(between.filter(box => box.kind === "comb" && box.x > 190).map(box => box.label)).not.toContain("Account number");
  });

  it("does not give a comb the label of the one before it when a named comb after it is as near", () => {
    // FLR(P) page 4: an account number comb, then a pair of sort code cells
    // with no print of their own, then the pair that prints "Sort code".
    const boxes = detectPageAnswerBoxes({
      text: [word("Account number", 40, 86, 60), word("Sort code", 226, 86, 36)],
      rects: [...comb(40, 100, 9), ...comb(182, 100, 2), ...comb(225, 100, 2)],
    });
    const combs = boxes.filter(box => box.kind === "comb").sort((left, right) => left.x - right.x);
    expect(combs.map(box => box.cells)).toEqual([9, 2, 2]);
    expect(combs[0].label).toBe("Account number");
    expect(combs[1].label).not.toBe("Account number");
    expect(combs[2].label).toBe("Sort code");
  });
});

describe("options", () => {
  it("keeps an option's own word, whatever question is printed near it", () => {
    // N1 style: a tall cell with an instruction at its top, and a separate
    // question with Yes and No far below it.
    const boxes = detectPageAnswerBoxes({
      text: [
        word("You must indicate your preferred hearing centre here", 44, 100, 300),
        word("Does, or will, your claim include any issues under the Human Rights Act 1998?", 44, 486, 400),
        word("Yes", 93, 511, 16), word("No", 93, 533, 12),
      ],
      segments: [h(40, 560, 96), h(40, 560, 560), v(40, 96, 560), v(560, 96, 560)],
      rects: [rect(73, 506, 14, 14), rect(73, 528, 14, 14)],
    });
    expect(boxes.filter(box => box.kind === "checkbox").map(box => box.label)).toEqual(["Yes", "No"]);
    const inline = detectPageAnswerBoxes({
      text: [word("Accounting method:", 60, 98, 70, 6), word("☐ Cash", 140, 98, 22, 6), word("☐ Accrual", 200, 98, 30, 6)],
    });
    expect(inline.map(box => box.label).sort()).toEqual(["Accrual", "Cash"]);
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

  it("stops a heading's lines at the line before the table", () => {
    // Form 4562 1996 line 6: line 5's words sit just above the headings.
    const text = [
      word("5", 30, 62, 6, 7), word("filing separately, see page 2", 300, 62, 80, 7),
      word("(c) Elected cost", 300, 70, 60, 7),
    ];
    const rows = [80, 94, 108, 122];
    const segments = [...rows.map(y => h(300, 380, y)), v(300, 80, 122), v(380, 80, 122)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box.label).not.toMatch(/filing separately|^5 /);
  });

  it("names a cell in a Yes/No column by its row, and shortens a long row so the column survives", () => {
    const question = "Did you sell or dispose of any property you placed in service during the tax year or in any earlier year that was listed property";
    const text = [word("Yes", 500, 70, 14, 7), word("No", 530, 70, 12, 7), word("36", 30, 84, 8, 7), word(question, 42, 84, 440, 7)];
    const segments = [h(495, 555, 80), h(495, 555, 94), h(495, 555, 108), v(495, 80, 108), v(525, 80, 108), v(555, 80, 108)];
    const boxes = detectPageAnswerBoxes({ text, segments }).filter(box => box.kind === "checkbox" && box.y < 90).sort((left, right) => left.x - right.x);
    expect(boxes.map(box => box.label.split(" / ").at(-1))).toEqual(["Yes", "No"]);
    for (const box of boxes) {
      expect(box.label.length).toBeLessThanOrEqual(120);
      expect(box.label).toMatch(/^36 Did you sell/);
    }
  });
});

describe("lines printed over several rows", () => {
  // Form 4562 1996 line 6: the line number is printed on the first row only,
  // and nothing closes the table on the left.
  const headings = [
    word("(a) Description of property", 133, 201.7, 83, 7),
    word("(b) Cost (business use only)", 288.4, 201.7, 88, 7),
    word("(c) Elected cost", 404, 201.7, 50, 7),
  ];
  const segments = [
    h(41.8, 567.6, 200.8), h(41.8, 474, 212.8), h(41.8, 474, 224.8), h(41.8, 474, 236.8),
    v(284.5, 200.8, 236.8), v(380.4, 200.8, 236.8), v(474, 200.8, 236.8),
  ];
  const rowsOf = boxes => [212.8, 224.8].map(y => boxes.filter(box => Math.abs(box.y - y) < 1).sort((left, right) => left.x - right.x));

  it("names each row of a line by its number and which row it is, and starts its first cell where the first row's does", () => {
    const boxes = detectPageAnswerBoxes({ text: [...headings, word("6", 47.4, 213.8, 5, 9)], segments });
    const [first, second] = rowsOf(boxes);
    expect(first.map(box => box.label)).toEqual([
      "(a) Description of property / 6, row 1", "(b) Cost (business use only) / 6, row 1", "(c) Elected cost / 6, row 1",
    ]);
    expect(second.map(box => box.label)).toEqual([
      "(a) Description of property / 6, row 2", "(b) Cost (business use only) / 6, row 2", "(c) Elected cost / 6, row 2",
    ]);
    expect(second[0].x).toBe(first[0].x);
    expect(second[0].width).toBe(first[0].width);
  });

  it("does not count a row with its own print beside it as another row of the line above", () => {
    const boxes = detectPageAnswerBoxes({
      text: [...headings, word("6", 47.4, 213.8, 5, 9), word("Federal income tax withheld", 2, 226, 38, 7)],
      segments,
    });
    const [, second] = rowsOf(boxes);
    for (const box of second) expect(box.label).not.toMatch(/row 2|\/ 6/);
  });

  it("keeps counting the rows of a line that prints its number again beside a later row", () => {
    const rows = [212.8, 224.8, 236.8, 248.8];
    const boxes = detectPageAnswerBoxes({
      text: [...headings, word("18", 46, 213.8, 9, 9), word("18", 46, 237.8, 9, 9)],
      segments: [h(41.8, 567.6, 200.8), ...rows.map(y => h(41.8, 474, y + 12)), h(41.8, 474, 212.8),
        v(284.5, 200.8, 260.8), v(380.4, 200.8, 260.8), v(474, 200.8, 260.8)],
    });
    const cost = rows.map(y => boxes.find(box => Math.abs(box.y - y) < 1 && box.x > 280 && box.x < 300));
    expect(cost.map(box => box.label)).toEqual([1, 2, 3, 4].map(index => `(b) Cost (business use only) / 18, row ${index}`));
  });
});
