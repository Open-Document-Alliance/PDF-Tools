// The pure answer-box detector: what it reads as a place to write, tick or
// sign from text and printed rules, what it leaves out, and how its boxes map
// back to MediaBox space on rotated and offset pages.
import { describe, expect, it } from "vitest";
import {
  detectPageAnswerBoxes,
  rasterRules,
  suggestedPlacement,
  viewportBoxToMediaBox,
} from "../server/form-boxes.js";

const word = (text, x, y, width, height = 7) => ({ text, x, y, width, height });
const h = (x1, x2, y) => ({ orientation: "horizontal", x1, y1: y, x2, y2: y });
const v = (x, y1, y2) => ({ orientation: "vertical", x1: x, y1, x2: x, y2 });
const rect = (x, y, width, height, verb = "stroke") => ({ x, y, width, height, verb });
const kinds = boxes => boxes.map(box => box.kind);

describe("ruled cells", () => {
  it("reads an empty ruled box as a text answer named by the label above it", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Your surname", 50, 90, 50)], rects: [rect(50, 100, 200, 18)] });
    expect(boxes).toEqual([expect.objectContaining({ kind: "text", label: "Your surname", x: 50, y: 100, width: 200, height: 18 })]);
  });

  it("puts the answer below a label printed in the cell's top band", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("1. LEGAL NAME (First, Middle, Last)", 52, 100.5, 120, 6)],
      segments: [h(50, 300, 100), h(50, 300, 122), v(50, 100, 122), v(300, 100, 122)],
    });
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toMatchObject({ kind: "text", label: "1. LEGAL NAME (First, Middle, Last)", x: 50, width: 250 });
    expect(boxes[0].y).toBeCloseTo(107, 0);
    expect(boxes[0].y + boxes[0].height).toBeCloseTo(122, 0);
  });

  it("reads an open row (rules above and below, a label in its top band) split by a divider", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("1 First name", 44, 100.5, 40, 6), word("2 Social security number", 302, 100.5, 70, 6)],
      segments: [h(42, 568, 100), h(42, 568, 120), v(300, 100, 120)],
    });
    expect(boxes.map(box => [box.label, Math.round(box.x), Math.round(box.width)])).toEqual([
      ["1 First name", 42, 258],
      ["2 Social security number", 300, 268],
    ]);
  });

  it("makes no row box of an empty open row, which is only the gap between other rows", () => {
    const boxes = detectPageAnswerBoxes({ segments: [h(42, 568, 100), h(42, 568, 120)] });
    expect(boxes.every(box => box.source === "answer_line")).toBe(true);
  });

  it("reads a small empty square as a checkbox named by the option beside it", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Yes", 64, 101, 14)], rects: [rect(50, 100, 10, 10)] });
    expect(boxes).toEqual([expect.objectContaining({ kind: "checkbox", label: "Yes" })]);
  });

  it("drops a frame that encloses other boxes, and shapes that are not printed", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Name", 60, 60, 30)],
      rects: [rect(40, 40, 400, 300), rect(60, 70, 200, 18), rect(0, 0, 612, 792, "clip"), rect(40, 10, 520, 8, "fill")],
    });
    expect(boxes).toEqual([expect.objectContaining({ kind: "text", x: 60, y: 70, width: 200 })]);
  });

  it("types a box from its label: signature, date", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Signature", 50, 90, 40), word("Date of birth", 300, 90, 50)],
      rects: [rect(50, 100, 200, 30), rect(300, 100, 100, 18)],
    });
    expect(kinds(boxes)).toEqual(["signature", "date"]);
  });

  it("leaves out boxes under an official-use heading", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("For IRS Use Only", 400, 80, 80), word("Name", 50, 90, 30)],
      rects: [rect(400, 100, 18, 18), rect(430, 100, 18, 18), rect(50, 100, 200, 18)],
    });
    expect(boxes).toEqual([expect.objectContaining({ label: "Name" })]);
  });
});

describe("comb rows", () => {
  it("groups touching equal cells into one comb, split where a gap breaks the row", () => {
    const cells = [0, 1, 0, 1, 2, 3].map((index, position) => rect((position < 2 ? 100 : 140) + index * 12, 200, 12, 16));
    const boxes = detectPageAnswerBoxes({ text: [word("Date DD MM", 100, 188, 50)], rects: cells });
    expect(boxes.map(box => [box.kind, box.cells, Math.round(box.x)])).toEqual([["comb", 2, 100], ["comb", 4, 140]]);
  });

  it("groups evenly spaced cells with small gaps, and treats a hint letter in each cell as empty", () => {
    const cells = Array.from({ length: 8 }, (_, index) => rect(100 + index * 18, 300, 15, 18));
    const hints = "DDMMYYYY".split("").map((letter, index) => word(letter, 104 + index * 18, 304, 6));
    const boxes = detectPageAnswerBoxes({ text: [word("Date of birth", 20, 304, 60), ...hints], rects: cells });
    expect(boxes).toEqual([expect.objectContaining({ kind: "comb", cells: 8, label: "Date of birth" })]);
  });

  it("does not take a lone printed number in a small box for an answer", () => {
    expect(detectPageAnswerBoxes({ text: [word("5", 103, 102, 5)], rects: [rect(100, 100, 12, 12)] })).toEqual([]);
  });
});

describe("answer lines", () => {
  it("reads a free rule with its label on the left as an answer line sitting on the rule", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Name:", 50, 193, 25)], segments: [h(80, 300, 200)] });
    expect(boxes).toEqual([expect.objectContaining({ kind: "text", label: "Name", line: true, x: 80, width: 220 })]);
    expect(boxes[0].y + boxes[0].height).toBe(200);
  });

  it("keeps a line with a small printed prefix such as $", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("$", 81, 192, 5)], segments: [h(80, 160, 200)] });
    expect(boxes).toHaveLength(1);
  });

  it("does not read underlined print, ruled tables, leaders or section rules as answer lines", () => {
    expect(detectPageAnswerBoxes({ text: [word("An underlined sentence of text", 80, 192, 150)], segments: [h(80, 230, 200)] })).toEqual([]);
    expect(detectPageAnswerBoxes({ segments: [h(80, 300, 200), h(80, 300, 208), h(80, 300, 216)] })
      .filter(box => box.y + box.height > 205)).toEqual([]);
    expect(detectPageAnswerBoxes({ text: [word("Enter the total", 20, 193, 55), word("5", 304, 193, 5)], segments: [h(80, 300, 200)] })).toEqual([]);
    expect(detectPageAnswerBoxes({ text: [word("Part I. Your details", 40, 202, 160, 12)], segments: [h(40, 560, 200)], pageWidth: 612 })).toEqual([]);
  });

  it("reads a short blank only when its statement follows it", () => {
    const withStatement = detectPageAnswerBoxes({ text: [word("I can lift 45 pounds", 102, 192, 80)], segments: [h(86, 100, 200)] });
    expect(withStatement).toEqual([expect.objectContaining({ label: "I can lift 45 pounds", width: 14 })]);
    expect(detectPageAnswerBoxes({ segments: [h(86, 100, 200)] })).toEqual([]);
  });

  it("reads underscore runs and checkbox glyphs printed as text", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Name ______________", 50, 100, 95), word("☐ Married", 50, 130, 40)],
    });
    expect(boxes.map(box => [box.kind, box.label])).toEqual([["text", "Name"], ["checkbox", "Married"]]);
    const checkbox = boxes.find(box => box.kind === "checkbox");
    expect(checkbox.y + checkbox.height).toBeCloseTo(137, 5);
  });
});

describe("raster rules", () => {
  it("finds thin dark lines in a rendered page, and skips solid blocks and text-like runs", () => {
    const width = 200;
    const height = 100;
    const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
    const paint = (x0, y0, x1, y1) => {
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) rgba.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
      }
    };
    paint(20, 40, 180, 42); // a 1 pt rule at scale 2
    paint(50, 10, 52, 90); // a vertical rule
    paint(100, 60, 190, 95); // a solid block
    paint(10, 5, 14, 7); // too short to be a rule
    const segments = rasterRules(rgba, width, height, 2);
    expect(segments).toContainEqual({ orientation: "horizontal", x1: 10, y1: 20.5, x2: 90, y2: 20.5 });
    expect(segments).toContainEqual({ orientation: "vertical", x1: 25.5, y1: 5, x2: 25.5, y2: 45 });
    expect(segments.every(segment => !(segment.orientation === "horizontal" && segment.y1 > 30))).toBe(true);
    expect(segments).toHaveLength(2);
  });

  it("feeds rules painted as images into the same cell finding", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Postcode", 20, 104, 40)],
      rasterSegments: [h(100, 196, 100), h(100, 196, 118), ...[100, 112, 124, 136, 148, 160, 172, 184, 196].map(x => v(x, 100, 118))],
    });
    expect(boxes).toEqual([expect.objectContaining({ kind: "comb", cells: 8, label: "Postcode" })]);
  });
});

describe("mapping boxes back to MediaBox space", () => {
  // PDF.js viewport transforms at scale 1 for a 600 x 800 MediaBox at (40, 60).
  const media = { x: 40, y: 60, width: 600, height: 800 };
  const viewports = {
    0: [1, 0, 0, -1, -40, 860],
    90: [0, 1, 1, 0, -60, -40],
    180: [-1, 0, 0, 1, 640, -60],
    270: [0, -1, -1, 0, 860, 640],
  };
  // A box at MediaBox top-left (100, 200), 150 x 20, in user space.
  const user = { left: 140, right: 290, top: 660, bottom: 640 };
  const apply = ([a, b, c, d, e, f], x, y) => [a * x + c * y + e, b * x + d * y + f];

  it.each(Object.keys(viewports))("recovers MediaBox coordinates on a page rotated %s degrees", rotation => {
    const transform = viewports[rotation];
    const corners = [[user.left, user.top], [user.right, user.top], [user.left, user.bottom], [user.right, user.bottom]]
      .map(([x, y]) => apply(transform, x, y));
    const xs = corners.map(([x]) => x);
    const ys = corners.map(([, y]) => y);
    const inViewport = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    expect(viewportBoxToMediaBox(inViewport, transform, media)).toEqual({ x: 100, y: 200, width: 150, height: 20 });
  });
});

describe("boxes at the page edge", () => {
  it("keeps a box clipped to an edge that is not a multiple of 0.1 pt on the page after rounding", () => {
    // A4: 595.276 x 841.89. Viewport: y flipped, no rotation.
    const media = { x: 0, y: 0, width: 595.276, height: 841.89 };
    const transform = [1, 0, 0, -1, 0, 841.89];
    const placed = viewportBoxToMediaBox({ x: 561.27, y: -0.03, width: 34.006, height: 20.03 }, transform, media);
    expect(placed.x + placed.width).toBeLessThanOrEqual(media.width);
    expect(placed.x).toBeGreaterThanOrEqual(0);
    expect(placed.y).toBeGreaterThanOrEqual(0);
    expect(placed).toMatchObject({ x: 561.3, y: 0, width: 33.9 });
  });
});

describe("suggested placement", () => {
  it("suggests a size near the page's label text, baseline for lines, and comb or tick settings", () => {
    expect(suggestedPlacement({ kind: "text", height: 18 }, 9)).toEqual({ font_size: 9, valign: "middle" });
    expect(suggestedPlacement({ kind: "text", height: 8, line: true }, 9)).toEqual({ font_size: 6, valign: "baseline" });
    expect(suggestedPlacement({ kind: "comb", height: 16, cells: 8 }, 9)).toEqual({ font_size: 11.2, comb: 8 });
    expect(suggestedPlacement({ kind: "checkbox", height: 10 }, 9)).toEqual({ mark: "tick" });
  });
});

describe("labels and estimates", () => {
  it("strips control characters from labels", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Name\u0000:", 50, 90, 40)], rects: [rect(50, 100, 200, 18)] });
    expect(boxes[0].label).toBe("Name");
  });

  it("takes an underscore blank's extent from the rule printed along its baseline", () => {
    // Average character width puts this run at about 75..170; the rule a
    // render shows runs 92..170 (a wide label before it).
    const boxes = detectPageAnswerBoxes({
      text: [word("WIDE NAME __________________", 50, 100, 120)],
      rasterSegments: [h(92, 170, 107)],
    });
    expect(boxes).toEqual([expect.objectContaining({ source: "underscores", x: 92, width: 78, label: "WIDE NAME" })]);
  });
});

// A ruled table: a header row of labelled cells over `rows` empty rows, with
// column edges at `edges` and rows `rowHeight` tall starting at `top`.
function table({ edges, headers, top = 100, headerHeight = 20, rowHeight = 12, rows = 3, open = { left: false, right: false } }) {
  const segments = [];
  const bottom = top + headerHeight + rows * rowHeight;
  const from = open.left ? edges[0] - 60 : edges[0];
  const to = open.right ? edges.at(-1) + 60 : edges.at(-1);
  segments.push(h(from, to, top), h(from, to, top + headerHeight));
  for (let row = 1; row <= rows; row += 1) segments.push(h(from, to, top + headerHeight + row * rowHeight));
  for (const x of edges) segments.push(v(x, top, bottom));
  const text = headers.map((header, index) => word(header, edges[index] + 2, top + 1, Math.min(60, edges[index + 1] - edges[index] - 4), 6));
  return { segments, text, top, headerHeight, rowHeight };
}

describe("tables", () => {
  it("does not return a column header as an answer, and names the cells below it after it", () => {
    const { segments, text } = table({ edges: [50, 150, 250, 350], headers: ["Name", "Relationship", "Occupation"] });
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.filter(box => box.y < 120)).toEqual([]);
    expect(boxes).toHaveLength(9);
    expect(new Set(boxes.map(box => box.label))).toEqual(new Set(["Name", "Relationship", "Occupation"]));
  });

  it("makes a cell a date when its column header asks for one", () => {
    const { segments, text } = table({ edges: [50, 150, 250], headers: ["Full name", "Date of birth (DD/MM/YYYY)"] });
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.filter(box => box.x === 150).map(box => box.kind)).toEqual(["date", "date", "date"]);
    expect(boxes.filter(box => box.x === 50).map(box => box.kind)).toEqual(["text", "text", "text"]);
  });

  it("finds the first and last columns of a table drawn without outer edges", () => {
    const { segments, text } = table({ edges: [110, 180, 250], headers: ["(b) Date", "(c) Cost"], open: { left: true, right: true } });
    // A row marker printed at the open left end of the first row.
    text.push(word("2", 52, 123, 4));
    const boxes = detectPageAnswerBoxes({ text, segments });
    const firstColumn = boxes.filter(box => box.x < 110 && box.y >= 120);
    const lastColumn = boxes.filter(box => box.x >= 250 && box.y >= 120);
    expect(firstColumn).toHaveLength(3);
    expect(lastColumn).toHaveLength(3);
    expect(firstColumn[0].x).toBeGreaterThan(56);
    // The marker is printed on its line's first row only; the rows under it
    // keep the same column rather than running into the markers' column.
    expect(firstColumn.map(box => box.x)).toEqual([firstColumn[0].x, firstColumn[0].x, firstColumn[0].x]);
  });

  it("keeps the first row a header holds when the rows are marked and no rule closes the header", () => {
    // Header cell 100..120 with its label in the top 7 pt, then rows B and
    // C; row markers A, B, C sit left of the table.
    const segments = [h(50, 250, 100), h(50, 250, 120), h(50, 250, 132), h(50, 250, 144), v(50, 100, 144), v(150, 100, 144), v(250, 100, 144)];
    const text = [word("(m) Date paid", 52, 101, 50, 6), word("(n) Dividends", 152, 101, 50, 6),
      word("A", 40, 110, 4), word("B", 40, 123, 4), word("C", 40, 135, 4)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.filter(box => box.x === 50).map(box => [box.kind, Math.round(box.y)])).toEqual([["date", 108], ["date", 120], ["date", 132]]);
    // Without the markers the header's room is not a row.
    const unmarked = detectPageAnswerBoxes({ text: text.slice(0, 2), segments });
    expect(unmarked.filter(box => box.x === 50).map(box => Math.round(box.y))).toEqual([120, 132]);
  });

  it("reads an amount and its printed cents column as one answer", () => {
    const segments = [h(300, 380, 100), h(300, 380, 112), h(300, 380, 124), h(300, 380, 136),
      v(300, 100, 136), v(358, 100, 136), v(380, 100, 136)];
    const text = [word("Rents received", 60, 104, 60), word("Royalties", 60, 116, 40), word("Other", 60, 128, 30)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.map(box => [Math.round(box.x), Math.round(box.width)])).toEqual([[300, 80], [300, 80], [300, 80]]);
  });

  it("names a cell by its column and its row, and takes the kind from the column alone", () => {
    const segments = [h(300, 460, 100), h(300, 460, 112), h(300, 460, 124), h(300, 460, 136),
      v(300, 100, 136), v(380, 100, 136), v(460, 100, 136)];
    const text = [word("(a) Amount", 305, 103, 40), word("(b) Cost", 385, 103, 30),
      word("1 Date of sale", 60, 116, 60), word("2 Year placed in service", 60, 128, 90)];
    expect(detectPageAnswerBoxes({ text, segments }).map(box => [box.kind, box.label])).toEqual([
      ["text", "(a) Amount / 1 Date of sale"], ["text", "(b) Cost / 1 Date of sale"],
      ["text", "(a) Amount / 2 Year placed in service"], ["text", "(b) Cost / 2 Year placed in service"],
    ]);
  });

  it("suggests writing an amount to the right of its cell, and nothing else", () => {
    // Form 4562 1996 line 6: a description column, then two money columns.
    const segments = [h(41.8, 474, 200.8), h(41.8, 474, 212.8), h(41.8, 474, 224.8), h(41.8, 474, 236.8),
      v(41.8, 200.8, 236.8), v(284.5, 200.8, 236.8), v(380.4, 200.8, 236.8), v(474, 200.8, 236.8)];
    const text = [word("(a) Description of property", 133, 201.7, 83), word("(b) Cost (business use only)", 288.4, 201.7, 88),
      word("(c) Elected cost", 404, 201.7, 50)];
    const boxes = detectPageAnswerBoxes({ text, segments }).sort((left, right) => left.y - right.y || left.x - right.x);
    expect(boxes.map(box => [box.label, suggestedPlacement(box, 9).align ?? "left"])).toEqual([
      ["(a) Description of property", "left"], ["(b) Cost (business use only)", "right"], ["(c) Elected cost", "right"],
      ["(a) Description of property", "left"], ["(b) Cost (business use only)", "right"], ["(c) Elected cost", "right"],
    ]);
    // A heading that asks for a count, a rate or a period is not money, even
    // with a money word in it.
    const counts = detectPageAnswerBoxes({
      text: [word("(a) Total miles", 305, 103, 50), word("(b) Rate of tax %", 385, 103, 60)],
      segments: [h(300, 460, 100), h(300, 460, 112), h(300, 460, 124), h(300, 460, 136), v(300, 100, 136), v(380, 100, 136), v(460, 100, 136)],
    });
    expect(counts.length).toBeGreaterThan(0);
    for (const box of counts) expect(suggestedPlacement(box, 9).align).toBeUndefined();
  });

  it("suggests writing an amount with a printed cents column to the right, whatever its heading", () => {
    const segments = [h(300, 380, 100), h(300, 380, 112), h(300, 380, 124), h(300, 380, 136),
      v(300, 100, 136), v(358, 100, 136), v(380, 100, 136)];
    const text = [word("Rents received", 60, 104, 60), word("Royalties", 60, 116, 40), word("Other", 60, 128, 30)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.map(box => suggestedPlacement(box, 9))).toEqual(boxes.map(() => expect.objectContaining({ align: "right" })));
    expect(suggestedPlacement({ kind: "text", height: 12 }, 9).align).toBeUndefined();
  });

  it("ticks the cells of a column headed Yes or No", () => {
    const segments = [h(500, 560, 120), h(500, 560, 144), h(500, 560, 168), v(500, 120, 168), v(530, 120, 168), v(560, 120, 168)];
    const text = [word("Yes", 505, 112, 12, 6), word("No", 538, 112, 10, 6)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.map(box => [box.kind, box.label])).toEqual([["checkbox", "Yes"], ["checkbox", "No"], ["checkbox", "Yes"], ["checkbox", "No"]]);
  });

  it("keeps rows of cells drawn edge to edge across the page, which are not a border", () => {
    const segments = [h(18, 583, 100), h(18, 583, 123)];
    for (let x = 18; x <= 583; x += 22.6) segments.push(v(x, 100, 123));
    const boxes = detectPageAnswerBoxes({ text: [word("Address", 18, 90, 30)], segments, pageWidth: 595 });
    expect(boxes).toEqual([expect.objectContaining({ kind: "comb", cells: 25, label: "Address" })]);
  });

  it("splits a comb at its separators into day, month and year, and leaves a lone Yes/No pair alone", () => {
    const cells = [];
    let x = 100;
    for (const group of [2, 2, 4]) {
      for (let index = 0; index < group; index += 1) {
        cells.push(rect(x, 200, 21, 23));
        x += 21;
      }
      cells.push(rect(x, 200, 11, 23));
      x += 11;
    }
    cells.pop();
    const boxes = detectPageAnswerBoxes({ text: [word("Date of birth", 100, 190, 50)], rects: cells });
    expect(boxes.filter(box => box.kind === "comb").map(box => box.cells)).toEqual([2, 2, 4]);
    const pair = detectPageAnswerBoxes({ text: [], rects: [rect(286, 300, 14, 23), rect(300, 300, 21, 23), rect(321, 300, 21, 23)] });
    expect(pair.filter(box => box.kind === "comb")).toEqual([]);
  });

  it("does not read a leader running from a question to its line number in the next box as an answer line", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Rents received", 60, 241, 60), word("3", 215, 241, 5)],
      segments: [h(123, 196, 248)],
    });
    expect(boxes.filter(box => box.line)).toEqual([]);
  });
});

describe("dotted lines", () => {
  it("reads a run of printed dots as an answer line, joining its pieces and taking the phrase around it", () => {
    const text = [word("on", 25, 289, 11), word("the", 39, 289, 14), word("(date", 56, 289, 20), word("of", 78, 289, 8), word("birth)", 88, 289, 22),
      word(".".repeat(50), 120, 289, 150), word(".".repeat(20), 270, 289, 60)];
    const boxes = detectPageAnswerBoxes({ text });
    expect(boxes).toEqual([expect.objectContaining({ kind: "date", line: true, source: "dotted", x: 120, width: 210 })]);
    expect(boxes[0].label).toContain("on the (date of birth)");
  });

  it("takes a caption after a dotted line, and leaves dots that lead to a line number", () => {
    const signed = detectPageAnswerBoxes({ text: [word(".".repeat(40), 300, 610, 170), word("Signature", 472, 610, 34), word("of", 508, 610, 7), word("Declarant", 517, 610, 33)] });
    expect(signed).toEqual([expect.objectContaining({ kind: "signature", source: "dotted" })]);
    const leader = detectPageAnswerBoxes({ text: [word("Total income", 60, 300, 50), word(".".repeat(30), 112, 300, 100), word("7", 220, 300, 5)] });
    expect(leader).toEqual([]);
  });

});

describe("several blanks in one run of text", () => {
  const run = (value, x = 50) => ({ text: value, x, y: 100, width: value.length * 4.5, height: 8 });
  const labelled = value => detectPageAnswerBoxes({ text: [run(value)] }).map(box => [box.kind, box.label]);

  it("gives each of two blanks only the words since the previous blank", () => {
    expect(labelled("Signature ____________ Date ____________")).toEqual([["signature", "Signature"], ["date", "Date"]]);
    expect(labelled("Date ____________ Signature ____________")).toEqual([["date", "Date"], ["signature", "Signature"]]);
  });

  it("gives each of three blanks of mixed kinds its own label", () => {
    expect(labelled("Printed name __________ Signature __________ Date signed __________"))
      .toEqual([["text", "Printed name"], ["signature", "Signature"], ["date", "Date signed"]]);
  });

  it("gives blanks that open a run the words after them, as tick blanks are printed", () => {
    expect(labelled("___ Yes ___ No")).toEqual([["text", "Yes"], ["text", "No"]]);
    expect(labelled("____ I can lift 45 pounds ____ I cannot")).toEqual([["text", "I can lift 45 pounds"], ["text", "I cannot"]]);
  });

  it("types a box by the keyword that comes first, so a combined signature and date stays a signature", () => {
    expect(labelled("Signature and date ____________")).toEqual([["signature", "Signature and date"]]);
    expect(labelled("Applicant's signature and date ____________")).toEqual([["signature", "Applicant's signature and date"]]);
    expect(labelled("Signature/Date ____________")).toEqual([["signature", "Signature/Date"]]);
    expect(labelled("Firma y fecha ____________")).toEqual([["signature", "Firma y fecha"]]);
    expect(labelled("Date signed ____________")).toEqual([["date", "Date signed"]]);
    // The same rule types ruled cells and answer lines.
    const cell = detectPageAnswerBoxes({ text: [word("Signature and date", 50, 90, 70)], rects: [rect(50, 100, 200, 18)] });
    expect(cell.map(box => box.kind)).toEqual(["signature"]);
  });

  it("lets a blank whose own words are only punctuation continue the blank before it", () => {
    expect(labelled("Date of birth ___/___/______")).toEqual([["date", "Date of birth"], ["date", "Date of birth"], ["date", "Date of birth"]]);
    expect(labelled("Phone ( ____ ) ____ - ____")).toEqual([["text", "Phone"], ["text", "Phone"], ["text", "Phone"]]);
  });

  it("takes the words after blanks only when the run opens with a blank and ends with words", () => {
    // "Page" printed as its own item, then "___ of ___".
    const page = detectPageAnswerBoxes({ text: [word("Page", 30, 100, 18, 8), run("___ of ___", 52)] });
    expect(page.map(box => [box.kind, box.label])).toEqual([["text", "Page"], ["text", "of"]]);
    // A tick blank, then a signature line, in one run.
    expect(labelled("____ I agree to the terms. Signature ____")).toEqual([["text", ""], ["signature", "I agree to the terms. Signature"]]);
  });

  it("names a blank with no words of its own from the nearest label", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Name", 30, 100, 20, 8), run("____________", 54)] });
    expect(boxes.map(box => [box.kind, box.label])).toEqual([["text", "Name"]]);
  });

  it("splits a run at blanks of three or more underscores only, as it finds them", () => {
    expect(labelled("Code A__B ____ Date ____")).toEqual([["text", "Code A__B"], ["date", "Date"]]);
  });

  it("keeps a single blank's label as before", () => {
    expect(labelled("Employee's signature ________________")).toEqual([["signature", "Employee's signature"]]);
  });
});

describe("guards on the table, comb and dotted-line rules", () => {
  const labels = boxes => boxes.map(box => box.label);

  it("keeps a page frame a border when only its two sides meet it", () => {
    // The sides stand just inside the rules' ends, so both meet each rule.
    const boxes = detectPageAnswerBoxes({
      text: [word("Form title", 30, 60, 60)],
      segments: [h(18, 583, 50), h(18, 583, 780), v(20, 50, 780), v(581, 50, 780)],
      pageWidth: 595,
    });
    expect(boxes.filter(box => box.width > 500)).toEqual([]);
  });

  it("does not read a short run of dots in a sentence as a blank", () => {
    expect(detectPageAnswerBoxes({ text: [word("See the instructions... for details", 50, 100, 140)] })).toEqual([]);
  });

  it("keeps two dotted runs apart when a gap separates them", () => {
    const boxes = detectPageAnswerBoxes({ text: [word(".".repeat(20), 50, 100, 60), word(".".repeat(20), 140, 100, 60)] });
    expect(boxes.filter(box => box.source === "dotted").map(box => [Math.round(box.x), Math.round(box.width)])).toEqual([[50, 60], [140, 60]]);
  });

  it("drops dots that run into a box edge", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Total income", 40, 100, 50), word(".".repeat(30), 92, 100, 100)], segments: [v(194, 96, 112)] });
    expect(boxes.filter(box => box.source === "dotted")).toEqual([]);
  });

  it("takes a caption printed under a dotted line as its label, over a heading above it", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Part 2 Declaration", 60, 290, 70), word(".".repeat(40), 60, 300, 150), word("(month)", 110, 309, 30, 6)],
    });
    expect(boxes).toEqual([expect.objectContaining({ source: "dotted", label: "(month)", kind: "date" })]);
  });

  it("keeps dots that end well before a line number as an answer line", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Name", 20, 300, 20), word(".".repeat(30), 42, 300, 100), word("7", 242, 300, 5)] });
    expect(boxes.filter(box => box.source === "dotted").length).toBe(1);
  });

  it("keeps a labelled cell an answer when most cells under it are not an empty column", () => {
    // "Name" spans three cells; only the middle one has an empty cell under it.
    const segments = [h(50, 350, 100), h(50, 350, 120), h(50, 350, 132), h(150, 250, 144),
      v(50, 100, 132), v(350, 100, 132), v(150, 120, 144), v(250, 120, 144)];
    const text = [word("Name", 52, 101, 20, 6), word("First", 52, 121, 20, 6), word("Last", 252, 121, 20, 6)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes).toContainEqual(expect.objectContaining({ label: "Name", x: 50, width: 300 }));
  });

  it("does not tick a wide column headed Yes", () => {
    const segments = [h(400, 520, 120), h(400, 520, 144), h(400, 520, 168), v(400, 120, 168), v(520, 120, 168)];
    const boxes = detectPageAnswerBoxes({ text: [word("Yes", 405, 112, 12, 6)], segments });
    expect(boxes.map(box => box.kind)).toEqual(["text", "text"]);
  });

  it("keeps a narrow column with its own heading apart from the wide one before it", () => {
    const segments = [h(300, 380, 100), h(300, 380, 112), h(300, 380, 124), h(300, 380, 136),
      v(300, 100, 136), v(358, 100, 136), v(380, 100, 136)];
    const text = [word("Amount", 302, 92, 30, 6), word("Code", 359, 92, 18, 6)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.filter(box => box.x >= 357).length).toBe(3);
  });

  it("does not extend a row past its open end over printed words", () => {
    const { segments, text } = table({ edges: [110, 180, 250], headers: ["(b) Date", "(c) Cost"], open: { left: true, right: false } });
    text.push(word("Description of property", 52, 123, 50), word("Second", 52, 135, 30));
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.filter(box => box.x < 110 && box.y >= 120)).toEqual([expect.objectContaining({ y: 144 })]);
  });

  it("does not type an amount as a date for the word year", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Amortization for this year", 50, 90, 110), word("12-year property", 300, 90, 70)], rects: [rect(50, 100, 200, 18), rect(300, 100, 200, 18)] });
    expect(boxes.map(box => box.kind)).toEqual(["text", "text"]);
  });

  it("does not take a cell 24 pt tall for a checkbox", () => {
    const boxes = detectPageAnswerBoxes({ text: [word("Amount", 20, 106, 30)], rects: [rect(60, 100, 21.6, 24)] });
    expect(boxes.map(box => box.kind)).toEqual(["text"]);
  });

  it("names a column by every header stacked above it", () => {
    // "(d) Sales price" over "(see page D-3)" over three empty rows.
    const segments = [h(50, 250, 100), h(50, 250, 112), h(50, 250, 124), h(50, 250, 136), h(50, 250, 148), h(50, 250, 160),
      v(50, 100, 160), v(150, 100, 160), v(250, 100, 160)];
    const text = [word("(d) Sales price", 52, 101, 50, 6), word("(e) Cost", 152, 101, 30, 6),
      word("(see page D-3)", 52, 113, 50, 6), word("(or other basis)", 152, 113, 50, 6)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(boxes.find(box => box.x === 50 && box.y === 124).label).toBe("(d) Sales price / (see page D-3)");
  });

  it("names the first column of a table drawn without a left edge after its header", () => {
    const { segments, text } = table({ edges: [110, 180, 250], headers: ["(b) Date", "(c) Cost"], open: { left: true, right: false } });
    text.push(word("(a) Description", 52, 101, 50, 6), word("2", 52, 123, 4));
    const boxes = detectPageAnswerBoxes({ text, segments });
    const first = boxes.filter(box => box.x < 110 && box.y >= 120);
    expect(first.length).toBe(3);
    expect(first.every(box => box.label.startsWith("(a) Description"))).toBe(true);
  });

  it("finds a header over other headers and names the cells with both", () => {
    // "Period" spans "From" and "To", each over a column of empty cells.
    const segments = [h(50, 250, 100), h(50, 250, 112), h(50, 250, 124), h(50, 250, 136), h(50, 250, 148),
      v(50, 100, 148), v(250, 100, 148), v(150, 112, 148)];
    const text = [word("Period", 52, 101, 30, 6), word("From", 52, 113, 20, 6), word("To", 152, 113, 10, 6)];
    const boxes = detectPageAnswerBoxes({ text, segments });
    expect(labels(boxes)).not.toContain("Period");
    expect(boxes.find(box => box.x === 50 && box.y === 124).label).toBe("Period / From");
  });

  it("does not name an unheaded column after text printed well above it", () => {
    const segments = [h(50, 150, 120), h(50, 150, 132), h(50, 150, 144), v(50, 120, 144), v(150, 120, 144)];
    const boxes = detectPageAnswerBoxes({ text: [word("Section title", 52, 90, 50)], segments });
    expect(labels(boxes).some(label => label.includes("Section title"))).toBe(false);
  });

  it("clips a box to the page and drops one drawn mostly past its edge", () => {
    const boxes = detectPageAnswerBoxes({
      text: [word("Name", 60, 90, 20), word("Off", 590, 190, 10)],
      rects: [rect(60, 100, 600, 18), rect(600, 200, 60, 18)],
      pageWidth: 612,
      pageHeight: 792,
    });
    expect(boxes.map(box => [Math.round(box.x), Math.round(box.x + box.width)])).toEqual([[60, 612]]);
  });

  it("finishes a dense page of cells quickly", () => {
    const rects = [];
    for (let index = 0; index < 4096; index += 1) rects.push(rect(10 + (index % 80) * 7, 20 + Math.floor(index / 80) * 9, 5, 5));
    const segments = [];
    for (let index = 0; index < 8192; index += 1) segments.push(h(5 + (index % 120) * 5, 8 + (index % 120) * 5, 5 + Math.floor(index / 120) * 7.5));
    const started = performance.now();
    detectPageAnswerBoxes({ text: [word("Name:", 10, 4, 20)], segments, rects, pageWidth: 612, pageHeight: 792 });
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 60_000);
});

describe("signature and date keywords", () => {
  const kindOf = label => detectPageAnswerBoxes({ text: [{ text: `${label} ____________`, x: 50, y: 100, width: 300, height: 8 }] })[0].kind;

  it.each([
    "Signature and date", "Date and signature", "Date & signature", "Signature/Date", "Signature / date",
    "Fecha y firma", "Firma y fecha", "Llofnod a dyddiad", "Dyddiad ac llofnod", "Unterschrift und Datum",
  ])("reads %j, a signature asked for with its date, as a signature", label => {
    expect(kindOf(label)).toBe("signature");
  });

  it.each(["Signature date", "Date of signature", "Date of signing", "Date signed", "Fecha de firma", "Fecha de la firma", "Dyddiad llofnodi"])(
    "reads %j, the date of a signature, as a date",
    label => {
      expect(kindOf(label)).toBe("date");
    },
  );

  it("recognises plural signatures", () => {
    expect(kindOf("Signatures of partners")).toBe("signature");
    expect(kindOf("Firmas")).toBe("signature");
  });

  it("types other labels by the keyword that comes first", () => {
    expect(kindOf("Date of birth")).toBe("date");
    expect(kindOf("Employee signature")).toBe("signature");
    expect(kindOf("Printed name")).toBe("text");
  });
});
