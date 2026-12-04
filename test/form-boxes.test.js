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
