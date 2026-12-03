// The form font is subset into every PDF fill_flat_form writes. fontkit's
// subsetter drops most glyph outlines from some builds of a font (the unhinted
// Noto Sans 2.015 among them), which renders as blank text while the text
// layer still reads correctly, so nothing but the outlines can show it.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { describe, expect, it } from "vitest";
import {
  FLAT_FORM_FONT_SHA256,
  FLAT_FORM_FONT_URL,
  embedFlatFormFont,
  loadFlatFormFontBytes,
} from "../server/flat-form.js";

// Every script the font is meant to cover, without spaces (a space glyph has
// no outline by design).
const COVERAGE = [
  "ABCXYZabcxyz0123456789",
  "ĀāĂăĄąĆćČčĎďĐđĘęĚěĞğĪīİıŁłŃńŇňŐőŒœŘřŚśŞşŠšŢţŤťŪūŮůŰűŸŹźŻżŽžßÆæØøÅåÇçÑñÜüÖöÄäÉéÈèÊêÎîÔôÛû",
  "ẠạẢảẤấẦầẨẩẪẫẬậẮắẰằẲẳẴẵẶặẸẹẺẻẼẽẾếỀềỂểỄễỆệỈỉỊịỌọỎỏỐốỒồỔổỖỗỘộỚớỜờỞởỠỡỢợỤụỦủỨứỪừỬửỮữỰựỲỳỴỵỶỷỸỹƠơƯư",
  "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρστυφχψωάέήίόύώϊϋΐΰς",
  "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдеёжзийклмнопрстуфхцчшщъыьэюяЄєІіЇїЎўЂђЋћЏџ",
  "—–“”‘’…•€£¥№§©®°±×÷",
].join("");

async function embeddedFontFile(bytes) {
  const doc = await PDFDocument.load(bytes);
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    const fontFile = object?.dict?.get?.(PDFName.of("FontFile2")) ?? object?.get?.(PDFName.of("FontFile2"));
    if (fontFile) {
      const stream = doc.context.lookup(fontFile);
      return Buffer.from(stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents());
    }
  }
  throw new Error("No embedded TrueType font found.");
}

async function subsetOf(fontBytes, text) {
  const doc = await PDFDocument.create();
  const font = await embedFlatFormFont(doc, fontBytes);
  doc.addPage([612, 792]).drawText(text, { x: 10, y: 400, size: 10, font });
  return fontkit.create(await embeddedFontFile(await doc.save()));
}

function glyphsWithoutOutline(subset) {
  const empty = [];
  for (let id = 1; id < subset.numGlyphs; id += 1) {
    if (subset.getGlyph(id).path.commands.length === 0) empty.push(id);
  }
  return empty;
}

describe("the form font", () => {
  it("is the pinned Noto Sans build", async () => {
    const bytes = await fs.readFile(FLAT_FORM_FONT_URL);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FLAT_FORM_FONT_SHA256);
    expect(await loadFlatFormFontBytes()).toEqual(bytes);
    const font = fontkit.create(bytes);
    expect(font.familyName).toBe("Noto Sans");
    expect(font.version).toMatch(/2\.015/);
  });

  it("has a glyph for every character it is meant to cover", async () => {
    const font = fontkit.create(await loadFlatFormFontBytes());
    const missing = [...COVERAGE].filter(character => !font.hasGlyphForCodePoint(character.codePointAt(0)));
    expect(missing).toEqual([]);
  });

  it("keeps every glyph outline when subset into a PDF", async () => {
    const subset = await subsetOf(await loadFlatFormFontBytes(), COVERAGE);
    expect(subset.numGlyphs).toBeGreaterThan(300);
    expect(glyphsWithoutOutline(subset)).toEqual([]);
  });
});
