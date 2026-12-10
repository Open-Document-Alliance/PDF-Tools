// Layout of fill_flat_form items: where text lands for each alignment, how it
// fits, how comb cells, dates and marks are drawn, and that a call either
// places every item or none. Positions are read back through PDF.js.
import { PDFDocument, PDFArray, PDFName, PDFRawStream, decodePDFRawStream, rgb } from "pdf-lib";
import { describe, expect, it } from "vitest";
import {
  drawFlatFormItems,
  embedFlatFormFont,
  formatFlatFormDate,
  layoutFlatFormText,
  loadFlatFormFontBytes,
  normalizeFlatFormItems,
  textInset,
  verifyFlatFormFontBytes,
} from "../server/flat-form.js";

const PAGE = [612, 792];

async function fill(rawItems, { mediaBox = null, cropBox = null } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage(PAGE);
  if (mediaBox) page.setMediaBox(...mediaBox);
  if (cropBox) page.setCropBox(...cropBox);
  const items = normalizeFlatFormItems(rawItems);
  const font = await embedFlatFormFont(doc, await loadFlatFormFontBytes());
  const placed = await drawFlatFormItems(doc, items, { font });
  return { placed, bytes: await doc.save() };
}

async function textItems(bytes) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loaded = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const content = await (await loaded.getPage(1)).getTextContent();
  await loaded.destroy();
  return content.items
    .filter(item => item.str.trim())
    .map(item => ({ text: item.str, x: item.transform[4], baseline: item.transform[5], width: item.width, size: item.transform[0] }));
}

async function contentOperators(bytes) {
  const doc = await PDFDocument.load(bytes);
  const contents = doc.getPages()[0].node.get(PDFName.of("Contents"));
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  return refs.map(ref => {
    const stream = doc.context.lookup(ref);
    return Buffer.from(stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents()).toString("latin1");
  }).join("\n");
}

const box = { page: 1, x: 100, y: 100, width: 200, height: 20 };
// Top-left y 100..120 on a 792 pt page: the box's bottom edge is at 672.
const BOX_BOTTOM = 792 - 120;

describe("fill_flat_form text layout", () => {
  it("left-aligns inside the box and centres the line vertically by default", async () => {
    const { placed, bytes } = await fill([{ kind: "text", ...box, value: "Ada Lovelace" }]);
    const [item] = await textItems(bytes);
    expect(item.text).toBe("Ada Lovelace");
    // 0.3 em of the 11 pt text from the box's left edge.
    expect(item.x).toBeCloseTo(103.3, 1);
    expect(placed[0]).toMatchObject({ kind: "text", font_size: 11, lines: 1, fit: "as_requested" });
    expect(item.baseline).toBeGreaterThan(BOX_BOTTOM + 2);
    expect(item.baseline + item.size * 0.8).toBeLessThan(BOX_BOTTOM + 20);
  });

  it("right-aligns and centres when asked", async () => {
    const { bytes } = await fill([
      { kind: "text", ...box, value: "Right", align: "right" },
      { kind: "text", ...box, y: 200, value: "Centre", align: "center" },
    ]);
    const [right, centre] = await textItems(bytes);
    expect(right.x + right.width).toBeCloseTo(296.7, 0);
    expect(centre.x + centre.width / 2).toBeCloseTo(200, 0);
  });

  it("sits on the box's bottom edge for answer lines", async () => {
    const { bytes } = await fill([{ kind: "text", ...box, value: "On the line", valign: "baseline", font_size: 10 }]);
    const [item] = await textItems(bytes);
    expect(item.baseline).toBeCloseTo(BOX_BOTTOM + 1.5, 1);
  });

  it("measures from the MediaBox, not the user-space origin", async () => {
    const { bytes } = await fill([{ kind: "text", ...box, value: "Offset" }], { mediaBox: [40, 60, 612, 792] });
    const [item] = await textItems(bytes);
    expect(item.x).toBeCloseTo(40 + 103.3, 1);
  });

  it("uses the requested size, and shrinks text that does not fit on one line", async () => {
    const { placed } = await fill([
      { kind: "text", ...box, value: "Short", font_size: 14 },
      { kind: "text", ...box, y: 200, width: 60, value: "A longer answer", font_size: 14 },
    ]);
    expect(placed[0]).toMatchObject({ font_size: 14, fit: "as_requested" });
    expect(placed[1].fit).toBe("shrunk");
    expect(placed[1].font_size).toBeLessThan(14);
    expect(placed[1].font_size).toBeGreaterThanOrEqual(6);
  });

  it("wraps at spaces and line breaks and keeps every line inside the box", async () => {
    const { placed, bytes } = await fill([{
      kind: "text", page: 1, x: 100, y: 100, width: 150, height: 60, fit: "wrap",
      value: "Flat 4, 12 Ул. Тверская\nМосква 125009, Российская Федерация",
    }]);
    expect(placed[0].lines).toBeGreaterThanOrEqual(3);
    const lines = await textItems(bytes);
    expect(lines.length).toBe(placed[0].lines);
    for (const line of lines) {
      expect(line.x).toBeGreaterThanOrEqual(100);
      expect(line.x + line.width).toBeLessThanOrEqual(250.01);
      expect(line.baseline).toBeLessThan(792 - 100);
      expect(line.baseline).toBeGreaterThan(792 - 160);
    }
    expect(lines.map(line => line.text).join(" ")).toContain("Тверская");
  });

  it("centres one character in each comb cell", async () => {
    const { bytes } = await fill([{ kind: "date", page: 1, x: 100, y: 100, width: 160, height: 16, value: "1987-03-09", format: "DDMMYYYY", comb: 8 }]);
    const characters = await textItems(bytes);
    expect(characters.map(item => item.text).join("")).toBe("09031987");
    characters.forEach((item, cell) => {
      expect(item.x + item.width / 2).toBeCloseTo(100 + 20 * cell + 10, 0);
    });
  });

  it("writes Latin Extended, Vietnamese, Greek and Cyrillic text that reads back as typed", async () => {
    const values = ["Nguyễn Thị Minh Khai", "Łódź Şişli Đặng", "Αθήνα", "Ёжик Москва"];
    const { bytes } = await fill(values.map((value, index) => ({ kind: "text", ...box, y: 100 + 30 * index, value })));
    expect((await textItems(bytes)).map(item => item.text)).toEqual(values);
  });

  it("formats dates from an ISO value", () => {
    const date = { year: 2026, month: 12, day: 3 };
    expect(formatFlatFormDate(date, "MM/DD/YYYY")).toBe("12/03/2026");
    expect(formatFlatFormDate(date, "D MMMM YYYY")).toBe("3 December 2026");
    expect(formatFlatFormDate(date, "DD.MM.YY")).toBe("03.12.26");
    expect(formatFlatFormDate(date, "MMM D, YYYY")).toBe("Dec 3, 2026");
  });
});

describe("fill_flat_form marks", () => {
  it("draws ticks and crosses as two round-capped strokes, a fill as a rectangle and a circle as curves", async () => {
    const mark = kind => ({ kind: "mark", page: 1, x: 100, y: 100, width: 10, height: 10, mark: kind });
    const strokes = operators => (operators.match(/ l\b/g) ?? []).length;
    const tick = await contentOperators((await fill([mark("tick")])).bytes);
    expect(strokes(tick)).toBe(2);
    expect(tick).toMatch(/\b1 J\b/);
    expect(strokes(await contentOperators((await fill([mark("cross")])).bytes))).toBe(2);
    expect(await contentOperators((await fill([mark("fill")])).bytes)).toMatch(/0 0 m\s+0 8 l\s+8 8 l\s+8 0 l\s+h\s+f\b/);
    expect(((await contentOperators((await fill([mark("circle")])).bytes)).match(/ c\b/g) ?? []).length).toBe(4);
  });

  it("draws no text for a mark", async () => {
    const { placed, bytes } = await fill([{ kind: "mark", ...box, mark: "tick" }]);
    expect(placed).toEqual([{ index: 0, kind: "mark", page: 1, mark: "tick" }]);
    expect(await textItems(bytes)).toEqual([]);
  });
});

describe("fill_flat_form refusals", () => {
  async function refusal(rawItems) {
    try {
      await fill(rawItems);
    } catch (error) {
      return error;
    }
    throw new Error("expected a refusal");
  }

  it.each([
    [[{ kind: "label", ...box, value: "x" }], /items\[0\]: 'kind'/],
    [[{ kind: "text", ...box, value: "x", colour: "red" }], /does not take 'colour'/],
    [[{ kind: "mark", ...box, value: "x" }], /does not take 'value'/],
    [[{ kind: "text", ...box, value: "" }], /non-empty string/],
    [[{ kind: "text", ...box, value: "two\nlines" }], /use fit: "wrap"/],
    [[{ kind: "text", ...box, value: "12345", comb: 4 }], /5 characters for 4 cells/],
    [[{ kind: "text", ...box, value: "1234", comb: 4, fit: "wrap" }], /cannot wrap/],
    [[{ kind: "date", ...box, value: "2026-02-30" }], /real date/],
    [[{ kind: "date", ...box, value: "2026-02-03", format: "YYYY%MM" }], /'format' must use/],
    [[{ kind: "text", ...box, value: "x", font_size: 100 }], /'font_size'/],
    [[{ kind: "text", ...box, width: 0, value: "x" }], /'width'/],
  ])("refuses an invalid item before drawing (%#)", async (items, message) => {
    const error = await refusal(items);
    expect(error.code).toBe("FLAT_FORM_ITEM_INVALID");
    expect(error.message).toMatch(message);
  });

  it("refuses a box off the page, text that cannot fit, and a character the font lacks, naming the item", async () => {
    expect((await refusal([{ kind: "text", ...box, x: 500, value: "x" }])).message).toMatch(/items\[0\]: the box falls outside page 1/);
    expect((await refusal([{ kind: "text", ...box, page: 2, value: "x" }])).message).toMatch(/page 2 does not exist/);
    expect((await refusal([{ kind: "text", ...box, width: 20, height: 10, value: "Far too long for this" }])).message)
      .toMatch(/does not fit the box's width even at 6 pt; use fit "wrap"/);
    expect((await refusal([{ kind: "text", ...box, value: "Too big", font_size: 30, fit: "none" }])).message)
      .toMatch(/taller than the box at the requested size/);
    const missing = await refusal([{ kind: "text", ...box, value: "ok" }, { kind: "text", ...box, value: "東京" }]);
    expect(missing.message).toMatch(/items\[1\]: the font has no glyph for "東" \(U\+6771\)/);
    expect(missing.item_index).toBe(1);
  });

  it("draws nothing when a later item is refused", async () => {
    const doc = await PDFDocument.create();
    doc.addPage(PAGE);
    const before = await doc.save();
    const font = await embedFlatFormFont(doc, await loadFlatFormFontBytes());
    const items = normalizeFlatFormItems([
      { kind: "text", ...box, value: "first" },
      { kind: "mark", ...box, y: 200 },
      { kind: "text", ...box, value: "東" },
    ]);
    await expect(drawFlatFormItems(doc, items, { font })).rejects.toThrow(/items\[2\]/);
    expect(doc.getPages()[0].node.get(PDFName.of("Contents"))).toEqual(
      (await PDFDocument.load(before)).getPages()[0].node.get(PDFName.of("Contents")),
    );
  });

  it("caps the number of items", () => {
    const many = Array.from({ length: 301 }, () => ({ kind: "mark", ...box }));
    expect(() => normalizeFlatFormItems(many)).toThrow(/1 to 300 items/);
    expect(() => normalizeFlatFormItems([])).toThrow(/1 to 300 items/);
  });
});

describe("fill_flat_form review fixes", () => {
  async function font() {
    const doc = await PDFDocument.create();
    return embedFlatFormFont(doc, await loadFlatFormFontBytes());
  }

  it("lays out the slowest call it accepts well inside the worker's time, and refuses more text than that", async () => {
    const doc = await PDFDocument.create();
    doc.addPage(PAGE);
    const embedded = await embedFlatFormFont(doc, await loadFlatFormFontBytes());
    // Unbroken random letters that must wrap by character and shrink: the
    // costliest shape per character.
    const letters = "abcdefghijklmnopqrstuvwxyzĂẶỊỖбΩ";
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const word = () => Array.from({ length: 1000 }, () => letters[Math.floor(random() * letters.length)]).join("");
    const raw = Array.from({ length: 60 }, () => ({ kind: "text", page: 1, x: 10, y: 10, width: 590, height: 140, fit: "wrap", value: word() }));
    const items = normalizeFlatFormItems(raw);
    const started = performance.now();
    const placed = await drawFlatFormItems(doc, items, { font: embedded });
    expect(performance.now() - started).toBeLessThan(6000);
    expect(placed).toHaveLength(60);
    expect(placed[0]).toMatchObject({ fit: "shrunk", characters: 1000 });
    expect(() => normalizeFlatFormItems([...raw, { ...raw[0], value: "x" }]))
      .toThrow(/carry 60001 characters of text in all; one call places at most 60000/);
  }, 30_000);

  it("refuses a box outside the page's CropBox, which would not show", async () => {
    const cropped = { cropBox: [50, 50, 500, 700] };
    const inside = await fill([{ kind: "text", page: 1, x: 100, y: 100, width: 200, height: 20, value: "Visible" }], cropped);
    expect(inside.placed).toHaveLength(1);
    await expect(fill([{ kind: "text", page: 1, x: 10, y: 100, width: 100, height: 20, value: "Hidden" }], cropped))
      .rejects.toThrow(/items\[0\]: the box falls outside the visible part of page 1/);
  });

  it("fits one line in a box as short as its ascent plus the baseline lift, and says why a shorter one is refused", async () => {
    const { placed } = await fill([{ kind: "text", page: 1, x: 100, y: 100, width: 200, height: 7.5, value: "Short box", valign: "baseline" }]);
    expect(placed[0].font_size).toBeGreaterThanOrEqual(6);
    const error = await fill([{ kind: "text", page: 1, x: 100, y: 100, width: 200, height: 5, value: "Too short" }]).catch(caught => caught);
    expect(error.message).toMatch(/the box is 5 pt tall, too short for text even at 6 pt; use a taller box/);
    expect(error.message).not.toMatch(/wrap/);
  });

  it("shrinks to the largest size that fits, to a tenth of a point", async () => {
    const embedded = await font();
    const item = normalizeFlatFormItems([{ kind: "text", page: 1, x: 0, y: 0, width: 80, height: 20, value: "A fairly long answer", font_size: 14 }])[0];
    const layout = layoutFlatFormText(embedded, item);
    expect(layout.adjusted).toBe(true);
    const larger = layoutFlatFormText(embedded, { ...item, font_size: layout.size + 0.1, fit: "none" });
    expect(larger.refused).toBeDefined();
    const same = layoutFlatFormText(embedded, { ...item, font_size: layout.size, fit: "none" });
    expect(same.lines).toEqual(["A fairly long answer"]);
  });

  it("starts a new line at every line break when wrapping", async () => {
    const embedded = await font();
    const item = normalizeFlatFormItems([{ kind: "text", page: 1, x: 0, y: 0, width: 400, height: 60, fit: "wrap", value: "one\ntwo" }])[0];
    expect(layoutFlatFormText(embedded, item).lines).toEqual(["one", "two"]);
  });

  it("refuses font bytes that are not the pinned font", async () => {
    const bytes = Buffer.from(await loadFlatFormFontBytes());
    bytes[1000] ^= 0xff;
    expect(() => verifyFlatFormFontBytes(bytes)).toThrow(/does not match its pinned digest/);
  });

  it("accepts years before 100, and refuses invisible or empty text", () => {
    expect(normalizeFlatFormItems([{ kind: "date", ...box, value: "0050-02-03", format: "YYYY-MM-DD" }])[0].value).toBe("0050-02-03");
    expect(() => normalizeFlatFormItems([{ kind: "text", ...box, value: "a\u200Bb" }])).toThrow(/invisible formatting character/);
    expect(() => normalizeFlatFormItems([{ kind: "text", ...box, value: "\u202Eabc" }])).toThrow(/invisible formatting character/);
    expect(() => normalizeFlatFormItems([{ kind: "text", ...box, value: "   " }])).toThrow(/no visible characters/);
  });

  it("gives a letter with a combining mark one comb cell", () => {
    const [item] = normalizeFlatFormItems([{ kind: "text", ...box, value: "x\u0301yz", comb: 3 }]);
    expect(item.comb).toBe(3);
    expect(() => normalizeFlatFormItems([{ kind: "text", ...box, value: "x\u0301yz", comb: 2 }])).toThrow(/3 characters for 2 cells/);
  });

  it("keeps text, descenders included, inside its box unless it sits on an answer line", async () => {
    const fontkitModule = await import("@pdf-lib/fontkit");
    const metrics = fontkitModule.default.create(await loadFlatFormFontBytes());
    const descent = -metrics.descent / metrics.unitsPerEm;
    for (const valign of ["middle", "top", "bottom"]) {
      const { placed, bytes } = await fill([{ kind: "text", page: 1, x: 100, y: 100, width: 300, height: 12, value: "Jgpqy Hamburg", font_size: 12, valign }]);
      const [item] = await textItems(bytes);
      const boxBottom = 792 - 112;
      expect(item.baseline - descent * placed[0].font_size, valign).toBeGreaterThanOrEqual(boxBottom - 0.01);
      expect(placed[0].font_size, valign).toBeLessThan(12);
    }
  });

  it("cuts the preview between whole characters, and refuses a soft hyphen", async () => {
    const value = `${"a".repeat(116)}x\u0301yz${"b".repeat(10)}`;
    const { placed } = await fill([{ kind: "text", page: 1, x: 20, y: 20, width: 560, height: 200, fit: "wrap", value }]);
    // 117 code points at most: x and its combining mark would make 118, so the
    // cut falls before the letter rather than between it and its mark.
    expect(placed[0].text).toBe(`${"a".repeat(116)}...`);
    expect(() => normalizeFlatFormItems([{ kind: "text", ...box, value: "co\u00ADoperate" }])).toThrow(/invisible formatting character/);
  });

  it("counts text in code points everywhere a limit applies", () => {
    const heavy = `x${"\u0301".repeat(9)}`.repeat(101);
    expect(() => normalizeFlatFormItems([{ kind: "text", ...box, value: heavy }])).toThrow(/longer than 1000 characters/);
    const items = Array.from({ length: 61 }, () => ({ kind: "text", ...box, value: "x".repeat(1000) }));
    expect(() => normalizeFlatFormItems(items)).toThrow(/carry 61000 characters/);
  });

  it("keeps tall stacked marks inside the box with valign baseline", async () => {
    const fontkitModule = await import("@pdf-lib/fontkit");
    const metrics = fontkitModule.default.create(await loadFlatFormFontBytes());
    const value = "ẪẬỄỖỘỮ Ấ Ầ";
    const run = metrics.layout(value, { ccmp: false });
    const top = Math.max(...run.glyphs.map(glyph => glyph.bbox.maxY)) / metrics.unitsPerEm;
    for (const height of [9, 12, 16]) {
      const { placed, bytes } = await fill([{ kind: "text", page: 1, x: 100, y: 100, width: 300, height, value, valign: "baseline" }]);
      const [item] = await textItems(bytes);
      expect(item.baseline + top * placed[0].font_size, `height ${height}`).toBeLessThanOrEqual(792 - 100 + 0.01);
    }
  });

  it("never lets a wrapped line run past the box by the font's real layout", async () => {
    const embedded = await font();
    let seed = 3;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const letters = "AVAWTo.,ilmwWẶỖбΩ ";
    for (let trial = 0; trial < 40; trial += 1) {
      const value = Array.from({ length: 200 }, () => letters[Math.floor(random() * letters.length)]).join("").trim() || "A";
      const width = 60 + Math.floor(random() * 300);
      const [item] = normalizeFlatFormItems([{ kind: "text", page: 1, x: 0, y: 0, width, height: 400, fit: "wrap", value }]);
      const layout = layoutFlatFormText(embedded, item);
      const inner = width - 2 * textInset(item, layout.size);
      for (const line of layout.lines) expect(embedded.widthOfTextAtSize(line, layout.size)).toBeLessThanOrEqual(inner + 1e-6);
    }
  });
});

describe("fill_flat_form text in a ruled cell", () => {
  // Form 4562 1996 line 6 column (b): a detected table cell runs to the
  // centre of its rules, so half of each rule lies inside the box.
  async function gapsFromRules(align) {
    const doc = await PDFDocument.create();
    const page = doc.addPage(PAGE);
    const cell = { x: 284.5, y: 212.8, width: 95.9, height: 12 };
    page.drawRectangle({ x: cell.x, y: 792 - cell.y - cell.height, width: cell.width, height: cell.height, borderWidth: 1, borderColor: rgb(0, 0, 0) });
    const font = await embedFlatFormFont(doc, await loadFlatFormFontBytes());
    await drawFlatFormItems(doc, normalizeFlatFormItems([{ kind: "text", page: 1, ...cell, value: "5000", font_size: 8.8, align }]), { font });
    const canvasModule = await import("@napi-rs/canvas");
    globalThis.Path2D ??= canvasModule.Path2D;
    globalThis.DOMMatrix ??= canvasModule.DOMMatrix;
    globalThis.ImageData ??= canvasModule.ImageData;
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loaded = await pdfjs.getDocument({ data: new Uint8Array(await doc.save()), verbosity: 0 }).promise;
    const scale = 8;
    const viewport = (await loaded.getPage(1)).getViewport({ scale });
    const canvas = canvasModule.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const context = canvas.getContext("2d");
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await (await loaded.getPage(1)).render({ canvasContext: context, viewport, canvas }).promise;
    await loaded.destroy();
    const top = Math.ceil((cell.y + 1) * scale);
    const bottom = Math.floor((cell.y + cell.height - 1) * scale);
    const pixels = context.getImageData(0, top, canvas.width, bottom - top).data;
    const inked = column => {
      let count = 0;
      for (let row = 0; row < bottom - top; row += 1) {
        const index = (row * canvas.width + column) * 4;
        if (pixels[index] + pixels[index + 1] + pixels[index + 2] < 384) count += 1;
      }
      return count;
    };
    // Rule columns are inked over the whole cell height; text columns only
    // part of it.
    const columns = [];
    for (let column = Math.floor((cell.x - 2) * scale); column <= Math.ceil((cell.x + cell.width + 2) * scale); column += 1) {
      const count = inked(column);
      columns.push({ column, rule: count >= (bottom - top) * 0.95, text: count > 0 && count < (bottom - top) * 0.95 });
    }
    const textColumns = columns.filter(entry => entry.text).map(entry => entry.column);
    const leftRule = Math.max(...columns.filter(entry => entry.rule && entry.column < textColumns[0]).map(entry => entry.column));
    const rightRule = Math.min(...columns.filter(entry => entry.rule && entry.column > textColumns.at(-1)).map(entry => entry.column));
    return { left: (textColumns[0] - leftRule - 1) / scale, right: (rightRule - textColumns.at(-1) - 1) / scale };
  }

  it("keeps a visible gap between the text and a cell's rules, measured from the rule's inner edge", async () => {
    // At least a quarter of an em: 2.2 pt at 8.8 pt.
    expect((await gapsFromRules("left")).left).toBeGreaterThanOrEqual(2.2);
    expect((await gapsFromRules("right")).right).toBeGreaterThanOrEqual(2.2);
  });
});
