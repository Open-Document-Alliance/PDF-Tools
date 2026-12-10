// Places many answers on a flat (field-less) PDF form in one pass: text,
// dates and marks, each in its own box. Shared by the local pdf-lib worker and
// the hosted service, so both draw the same bytes from the same items.
//
// Coordinates follow the canonical convention in helpers.js: TOP-LEFT origin,
// in points, relative to the page's MediaBox, in the page's own (unrotated)
// space, the same space apply_text and detect_signature_zones use.
//
// Text is set in Noto Sans (SIL Open Font License 1.1, see
// vendor/fonts/NOTICE.md), subset into each PDF, so names in Latin Extended,
// Vietnamese, Greek and Cyrillic come out as typed. Contextual glyph
// composition (`ccmp`) is off: with it on, fontkit decomposes precomposed
// letters such as "ị" into a base and a mark glyph without a Unicode value of
// its own, so the letter renders but some readers extract it wrongly (PDF.js
// gives a stray control character in place of the mark).
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import {
  LineCapStyle,
  concatTransformationMatrix,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { getPageBoxGeometry } from "./helpers.js";

// Noto Sans Regular 2.015, hinted TrueType build. The unhinted build loses
// most of its glyph outlines when fontkit subsets it; this one does not
// (test/flat-form-font.test.js checks every outline survives).
export const FLAT_FORM_FONT_URL = new URL("../vendor/fonts/NotoSans-Regular.ttf", import.meta.url);
export const FLAT_FORM_FONT_SHA256 = "478c558ea716033cd60c03438f628dfa75694dcf6b5f6d505a2f05fd2b4f3823";
let fontBytesPromise = null;

// The bytes are the shipped font, or this refuses them.
export function verifyFlatFormFontBytes(bytes) {
  if (createHash("sha256").update(bytes).digest("hex") !== FLAT_FORM_FONT_SHA256) {
    throw new Error("The bundled form font does not match its pinned digest; reinstall PDF Tools.");
  }
  return bytes;
}

// The shipped font, read once and checked against its pinned digest.
export function loadFlatFormFontBytes() {
  fontBytesPromise ??= fs.readFile(FLAT_FORM_FONT_URL).then(verifyFlatFormFontBytes, error => {
    if (error?.code === "ENOENT") throw new Error("The bundled form font is missing from this installation; reinstall PDF Tools.");
    throw error;
  });
  fontBytesPromise.catch(() => { fontBytesPromise = null; });
  return fontBytesPromise;
}

export const FLAT_FORM_MAX_ITEMS = 300;
export const FLAT_FORM_MAX_TEXT_LENGTH = 1000;
// All the text one call may carry. Drawing runs a full OpenType layout per
// line (kerning and mark positioning), so a call's time grows with its text;
// this keeps the slowest shape (unbroken random letters that wrap and shrink)
// a small part of the worker's 30 seconds.
export const FLAT_FORM_MAX_TOTAL_TEXT = 60_000;
export const FLAT_FORM_MIN_FONT_SIZE = 6;
export const FLAT_FORM_MAX_FONT_SIZE = 72;
export const FLAT_FORM_MAX_COMB_CELLS = 64;
const AUTO_FONT_SIZE_CAP = 11;
const INK = rgb(0.05, 0.05, 0.15);
const KINDS = ["text", "date", "mark"];
const MARKS = ["tick", "cross", "fill", "circle"];
const FITS = ["shrink", "wrap", "none"];
const ALIGNS = ["left", "center", "right"];
const VALIGNS = ["middle", "top", "bottom", "baseline"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const DATE_TOKEN = /YYYY|YY|MMMM|MMM|MM|M|DD|D/g;
const HAS_DATE_TOKEN = /YYYY|YY|MMMM|MMM|MM|M|DD|D/;
const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFEFF\uFFA0]/;
const DATE_FORMAT = /^(?:YYYY|YY|MMMM|MMM|MM|M|DD|D|[ /.,-])+$/;
const TEXT_KEYS = ["value", "font_size", "fit", "align", "valign", "comb"];
const ITEM_KEYS = {
  text: ["kind", "page", "x", "y", "width", "height", "rotate", ...TEXT_KEYS],
  date: ["kind", "page", "x", "y", "width", "height", "rotate", ...TEXT_KEYS, "format"],
  mark: ["kind", "page", "x", "y", "width", "height", "rotate", "mark"],
};

function itemError(index, message) {
  const error = new Error(`items[${index}]: ${message}`);
  error.code = "FLAT_FORM_ITEM_INVALID";
  error.item_index = index;
  return error;
}

function finiteNumber(value, index, name, { min, exclusiveMin = false, max = null }) {
  const below = exclusiveMin ? value <= min : value < min;
  if (typeof value !== "number" || !Number.isFinite(value) || below || (max !== null && value > max)) {
    const range = `${exclusiveMin ? ">" : ">="} ${min}${max === null ? "" : ` and <= ${max}`}`;
    throw itemError(index, `'${name}' must be a finite number ${range}.`);
  }
  return value;
}

function oneOf(value, allowed, fallback, index, name) {
  if (value === undefined) return fallback;
  if (!allowed.includes(value)) throw itemError(index, `'${name}' must be one of ${allowed.join(", ")}.`);
  return value;
}

// ISO calendar date, checked as a real day.
function parseIsoDate(value, index) {
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (match) {
    const [year, month, day] = match.slice(1).map(Number);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) {
      return { year, month, day };
    }
  }
  throw itemError(index, "'value' must be a real date written YYYY-MM-DD.");
}

export function formatFlatFormDate({ year, month, day }, format) {
  return format.replace(DATE_TOKEN, token => {
    switch (token) {
      case "YYYY": return String(year).padStart(4, "0");
      case "YY": return String(year % 100).padStart(2, "0");
      case "MMMM": return MONTHS[month - 1];
      case "MMM": return MONTHS[month - 1].slice(0, 3);
      case "MM": return String(month).padStart(2, "0");
      case "M": return String(month);
      case "DD": return String(day).padStart(2, "0");
      default: return String(day);
    }
  });
}

// Validates and normalizes the items of one call. Every item is checked before
// anything is drawn, so a call either places all of its items or none.
// `pageCount` and `pageSizes` (MediaBox width and height per page) are known
// only once the document is open; without them only the shape is checked.
export function normalizeFlatFormItems(items, { pageSizes = null } = {}) {
  if (!Array.isArray(items) || items.length < 1 || items.length > FLAT_FORM_MAX_ITEMS) {
    const error = new Error(`'items' must be an array of 1 to ${FLAT_FORM_MAX_ITEMS} items.`);
    error.code = "FLAT_FORM_ITEM_INVALID";
    throw error;
  }
  const normalized = items.map((raw, index) => normalizeItem(raw, index, pageSizes));
  const total = normalized.reduce((sum, item) => sum + (item.value ? codePoints(item.value) : 0), 0);
  if (total > FLAT_FORM_MAX_TOTAL_TEXT) {
    const error = new Error(
      `The items carry ${total} characters of text in all; one call places at most ${FLAT_FORM_MAX_TOTAL_TEXT}. Split the fill into several calls.`,
    );
    error.code = "FLAT_FORM_ITEM_INVALID";
    throw error;
  }
  return normalized;
}

function normalizeItem(raw, index, pageSizes) {
  {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw itemError(index, "must be an object.");
    const kind = raw.kind;
    if (!KINDS.includes(kind)) throw itemError(index, `'kind' must be one of ${KINDS.join(", ")}.`);
    const unknown = Object.keys(raw).filter(key => !ITEM_KEYS[kind].includes(key));
    if (unknown.length > 0) throw itemError(index, `a ${kind} item does not take ${unknown.map(key => `'${key}'`).join(", ")}.`);
    if (!Number.isInteger(raw.page) || raw.page < 1) throw itemError(index, "'page' must be an integer >= 1.");
    const box = {
      page: raw.page,
      x: finiteNumber(raw.x, index, "x", { min: 0 }),
      y: finiteNumber(raw.y, index, "y", { min: 0 }),
      width: finiteNumber(raw.width, index, "width", { min: 0, exclusiveMin: true }),
      height: finiteNumber(raw.height, index, "height", { min: 0, exclusiveMin: true }),
    };
    if (pageSizes) {
      const size = pageSizes[box.page - 1];
      if (!size) throw itemError(index, `page ${box.page} does not exist (the document has ${pageSizes.length} pages).`);
      if (box.x + box.width > size.width + 1e-6 || box.y + box.height > size.height + 1e-6) {
        throw itemError(
          index,
          `the box (${box.x}, ${box.y}, ${box.width}x${box.height}) falls outside page ${box.page} ` +
          `(${size.width.toFixed(0)}x${size.height.toFixed(0)} pt, top-left origin).`,
        );
      }
    }
    // The turn that makes the content read upright: the page's /Rotate
    // when its printed text reads upright as displayed (detect_form_boxes
    // suggests it), 0 when it reads upright unrotated.
    box.rotate = raw.rotate === undefined ? 0 : raw.rotate;
    if (![0, 90, 180, 270].includes(box.rotate)) throw itemError(index, "'rotate' must be 0, 90, 180 or 270.");
    if (kind === "mark") {
      return { kind, ...box, mark: oneOf(raw.mark, MARKS, "tick", index, "mark") };
    }
    let value;
    if (kind === "date") {
      const format = raw.format === undefined ? "YYYY-MM-DD" : raw.format;
      if (typeof format !== "string" || format.length > 40 || !DATE_FORMAT.test(format) || !HAS_DATE_TOKEN.test(format)) {
        throw itemError(index, "'format' must use YYYY, YY, MMMM, MMM, MM, M, DD or D with space, /, ., ',' or - between them.");
      }
      value = formatFlatFormDate(parseIsoDate(raw.value, index), format);
    } else {
      if (typeof raw.value !== "string" || raw.value.length < 1) throw itemError(index, "'value' must be a non-empty string.");
      value = raw.value.normalize("NFC");
      if (codePoints(value) > FLAT_FORM_MAX_TEXT_LENGTH) {
        throw itemError(index, `'value' is longer than ${FLAT_FORM_MAX_TEXT_LENGTH} characters.`);
      }
    }
    const fit = oneOf(raw.fit, FITS, "shrink", index, "fit");
    const comb = raw.comb === undefined ? null : raw.comb;
    if (comb !== null && (!Number.isInteger(comb) || comb < 2 || comb > FLAT_FORM_MAX_COMB_CELLS)) {
      throw itemError(index, `'comb' must be an integer from 2 to ${FLAT_FORM_MAX_COMB_CELLS}.`);
    }
    if (comb !== null && fit === "wrap") throw itemError(index, "'comb' places one character per cell and cannot wrap.");
    // A line break is a layout instruction only wrap can follow.
    const controls = fit === "wrap" ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/ : /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
    if (controls.test(value)) {
      throw itemError(index, fit === "wrap"
        ? "'value' contains a control character."
        : "'value' contains a line break or control character; use fit: \"wrap\" for more than one line.");
    }
    if (INVISIBLE.test(value)) {
      throw itemError(index, "'value' contains an invisible formatting character (zero-width or bidirectional control), which would not show.");
    }
    if (!value.trim()) throw itemError(index, "'value' has no visible characters.");
    if (comb !== null && graphemes(value).length > comb) {
      throw itemError(index, `'value' has ${graphemes(value).length} characters for ${comb} cells.`);
    }
    return {
      kind,
      ...box,
      value,
      font_size: raw.font_size === undefined
        ? null
        : finiteNumber(raw.font_size, index, "font_size", { min: FLAT_FORM_MIN_FONT_SIZE, max: FLAT_FORM_MAX_FONT_SIZE }),
      fit,
      align: comb !== null ? "center" : oneOf(raw.align, ALIGNS, "left", index, "align"),
      valign: oneOf(raw.valign, VALIGNS, "middle", index, "valign"),
      comb,
    };
  }
}

export function flatFormNeedsFont(items) {
  return items.some(item => item.kind !== "mark");
}

export async function embedFlatFormFont(pdfDoc, fontBytes) {
  pdfDoc.registerFontkit(fontkit);
  return pdfDoc.embedFont(fontBytes, { subset: true, features: { ccmp: false } });
}

function missingCharacters(font, value) {
  const missing = new Set();
  for (const character of value) {
    if (character === "\n") continue;
    if (!font.embedder.font.hasGlyphForCodePoint(character.codePointAt(0))) missing.add(character);
  }
  return [...missing];
}

function describeCharacter(character) {
  return `"${character}" (U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")})`;
}

// Text is counted in Unicode code points everywhere a limit applies, so a
// letter carrying many combining marks counts for all of them.
const codePoints = value => [...value].length;
const graphemes = value => [...new Intl.Segmenter("und", { granularity: "grapheme" }).segment(value)].map(part => part.segment);

// Widths at 1 pt, measured once per string: a font's advance widths scale
// linearly with size, so every size tried reuses them.
function unitMeasure(font) {
  const cache = new Map();
  return text => {
    let width = cache.get(text);
    if (width === undefined) {
      width = font.widthOfTextAtSize(text, 1);
      cache.set(text, width);
    }
    return width;
  };
}

// Breaks a value into lines that fit `maxWidth` at `size`, at spaces where it
// can and inside a word only when the word alone is too wide. Line breaks in
// the value always start a new line. One pass over the words per size.
function wrapLines(measure, words, size, maxWidth) {
  const limit = maxWidth / size;
  const space = measure(" ");
  const lines = [];
  const widths = [];
  for (const paragraph of words) {
    let line = "";
    let lineWidth = 0;
    for (const { word, width: wordWidth, characters } of paragraph) {
      const joined = line ? lineWidth + space + wordWidth : wordWidth;
      if (joined <= limit) {
        line = line ? `${line} ${word}` : word;
        lineWidth = joined;
        continue;
      }
      if (line) {
        lines.push(line);
        widths.push(lineWidth);
      }
      line = "";
      lineWidth = 0;
      if (wordWidth <= limit) {
        line = word;
        lineWidth = wordWidth;
        continue;
      }
      let piece = "";
      let pieceWidth = 0;
      for (const character of characters()) {
        const characterWidth = measure(character);
        if (piece && pieceWidth + characterWidth > limit) {
          lines.push(piece);
          widths.push(pieceWidth);
          piece = "";
          pieceWidth = 0;
        }
        piece += character;
        pieceWidth += characterWidth;
      }
      line = piece;
      lineWidth = pieceWidth;
    }
    lines.push(line);
    widths.push(lineWidth);
  }
  return { lines, widths };
}

// A value split once into paragraphs and words, with each word's width at
// 1 pt and its characters on demand, for every size the layout tries.
function wordsOf(measure, value) {
  return value.split("\n").map(paragraph => paragraph.split(/ +/).map(word => {
    let characters = null;
    return { word, width: measure(word), characters: () => (characters ??= graphemes(word)) };
  }));
}

// How far a value's ink reaches above and below its baseline, per point of
// size: the font's ascent and descent, or further where the text's own glyphs
// reach (stacked Vietnamese marks rise above the ascent).
function inkExtent(font, value) {
  const ascent = font.heightAtSize(1, { descender: false });
  const descent = Math.max(0, font.heightAtSize(1) - ascent);
  const fontkitFont = font.embedder.font;
  let top = ascent;
  let bottom = descent;
  for (const glyph of fontkitFont.layout(value.replace(/\n/g, " "), font.embedder.fontFeatures).glyphs) {
    const box = glyph.bbox;
    if (Number.isFinite(box.maxY)) top = Math.max(top, box.maxY / fontkitFont.unitsPerEm);
    if (Number.isFinite(box.minY)) bottom = Math.max(bottom, -box.minY / fontkitFont.unitsPerEm);
  }
  return { top, bottom };
}

function verticalMetrics(extent, size) {
  return { ascent: extent.top * size, descent: extent.bottom * size, lineHeight: size * 1.2 };
}

// How far valign "baseline" lifts the baseline above the box's bottom edge.
const baselineLift = size => Math.max(1, size * 0.15);

// How far text keeps from the box's left and right edges. A detected table
// cell runs to the centre of its rules, so the gap is measured from there:
// 0.3 em, at least 2 pt, and never more than a tenth of a narrow box.
export const textInset = (item, size) => Math.min(item.width * 0.1, Math.max(2, size * 0.3));

// Chooses the size and lines for a text item. Returns { size, lines,
// adjusted } or { refused } saying whether the box is too short or too narrow.
export function layoutFlatFormText(font, item) {
  const measure = unitMeasure(font);
  const innerWidthAt = size => item.width - 2 * textInset(item, size);
  const innerHeight = item.height;
  const cells = item.comb ? graphemes(item.value) : null;
  const words = item.fit === "wrap" ? wordsOf(measure, item.value) : null;
  const baseline = item.valign === "baseline";
  const extent = inkExtent(font, item.value);
  const cellWidth = item.comb ? item.width / item.comb : null;
  const requested = item.font_size ?? Math.min(item.height * 0.7, AUTO_FONT_SIZE_CAP);
  const start = Math.max(FLAT_FORM_MIN_FONT_SIZE, Math.min(requested, FLAT_FORM_MAX_FONT_SIZE));
  // Text stays inside its box, descenders included, except on an answer
  // line (valign "baseline"), where one line needs only its ascent above the
  // line and its descenders may cross it, as handwriting does.
  const check = size => {
    const { ascent, descent, lineHeight } = verticalMetrics(extent, size);
    if (cells) {
      const widest = Math.max(...cells.map(measure)) * size;
      if ((baseline ? ascent + baselineLift(size) : ascent + descent) > innerHeight + 1e-6) return { refused: "short" };
      return widest <= cellWidth * 0.9 ? { lines: [item.value] } : { refused: "narrow" };
    }
    const wrapped = words ? wrapLines(measure, words, size, innerWidthAt(size)) : { lines: [item.value], widths: [measure(item.value)] };
    const { lines, widths } = wrapped;
    const blockHeight = lines.length === 1 && baseline
      ? ascent + baselineLift(size)
      : ascent + descent + (lines.length - 1) * lineHeight;
    if (blockHeight > innerHeight + 1e-6) return { refused: lines.length === 1 ? "short" : "lines" };
    if (widths.some(width => width * size > innerWidthAt(size) + 1e-6)) return { refused: "narrow" };
    return { lines, widths };
  };
  // Wrapped widths add up characters' own advances; the exact width of a
  // line can differ by kerning, so the chosen size is checked line by line
  // and stepped down a tenth of a point until every line fits.
  const exact = result => {
    if (!result.lines) return result;
    if (!words) return { ...result, extent };
    let { size, lines, widths } = result;
    // Only a line near the limit can be pushed over it by kerning.
    const over = () => lines.some((line, index) => widths[index] * size > innerWidthAt(size) * 0.97
      && font.widthOfTextAtSize(line, size) > innerWidthAt(size) + 1e-6);
    for (let step = 0; step < 20 && over(); step += 1) {
      size = Math.round((size - 0.1) * 10) / 10;
      if (size < FLAT_FORM_MIN_FONT_SIZE) return { refused: "narrow" };
      const next = check(size);
      if (!next.lines) return { refused: next.refused };
      ({ lines, widths } = next);
    }
    if (over()) return { refused: "narrow" };
    return { size, lines, extent, adjusted: result.adjusted || size !== result.size };
  };
  const first = check(start);
  if (first.lines) return exact({ size: start, lines: first.lines, widths: first.widths, adjusted: false });
  if (item.fit === "none") return { refused: first.refused === "narrow" ? "narrow_at_size" : "short_at_size" };
  const smallest = check(FLAT_FORM_MIN_FONT_SIZE);
  if (!smallest.lines) return { refused: smallest.refused };
  // Largest size that fits, in tenths of a point.
  let low = FLAT_FORM_MIN_FONT_SIZE * 10;
  let high = Math.floor(start * 10);
  let best = { size: FLAT_FORM_MIN_FONT_SIZE, lines: smallest.lines, widths: smallest.widths };
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const attempt = check(middle / 10);
    if (attempt.lines) {
      low = middle;
      best = { size: middle / 10, lines: attempt.lines, widths: attempt.widths };
    } else {
      high = middle;
    }
  }
  return exact({ ...best, adjusted: true });
}

function textOrigin(font, item, layout, geometry) {
  const { ascent, descent, lineHeight } = verticalMetrics(layout.extent, layout.size);
  const bottom = geometry.originY + geometry.height - item.y - item.height;
  const top = bottom + item.height;
  const lines = layout.lines.length;
  const blockHeight = ascent + descent + (lines - 1) * lineHeight;
  let firstBaseline;
  if (item.valign === "top") firstBaseline = top - ascent;
  else if (item.valign === "bottom") firstBaseline = bottom + Math.min(descent, item.height - ascent) + (lines - 1) * lineHeight;
  else if (item.valign === "baseline") {
    // The baseline sits just above an answer line drawn along the box's
    // bottom edge; descenders may cross the line.
    firstBaseline = bottom + baselineLift(layout.size) + (lines - 1) * lineHeight;
  } else if (blockHeight > item.height) {
    // A box shorter than the line: centre the letters' ascent in it.
    firstBaseline = bottom + (item.height - ascent) / 2;
  } else firstBaseline = bottom + (item.height + blockHeight) / 2 - ascent;
  return { left: geometry.originX + item.x, firstBaseline, lineHeight };
}

function drawText(page, font, item, layout, geometry) {
  const { left, firstBaseline, lineHeight } = textOrigin(font, item, layout, geometry);
  if (item.comb) {
    const cellWidth = item.width / item.comb;
    graphemes(item.value).forEach((character, cell) => {
      const width = font.widthOfTextAtSize(character, layout.size);
      page.drawText(character, {
        x: left + cell * cellWidth + (cellWidth - width) / 2,
        y: firstBaseline,
        size: layout.size,
        font,
        color: INK,
      });
    });
    return;
  }
  const inset = textInset(item, layout.size);
  layout.lines.forEach((line, row) => {
    const width = font.widthOfTextAtSize(line, layout.size);
    let x = left + inset;
    if (item.align === "center") x = left + (item.width - width) / 2;
    else if (item.align === "right") x = left + item.width - inset - width;
    if (line) {
      page.drawText(line, { x, y: firstBaseline - row * lineHeight, size: layout.size, font, color: INK });
    }
  });
}

// The start of a long text: at most 120 code points, cut between whole
// characters.
function previewOf(value) {
  if (codePoints(value) <= 120) return value;
  let preview = "";
  for (const character of graphemes(value)) {
    if (codePoints(preview) + codePoints(character) > 117) break;
    preview += character;
  }
  return `${preview}...`;
}

// Where an item is laid out. Unturned, that is its own box on the page. Turned
// by `rotate`, it is a box of its own at the origin (width and height swapped
// for a quarter turn), drawn through a matrix that maps it onto the item's box
// in page space, so its text reads upright on a page displayed at that turn.
function turnedFrame(item, geometry) {
  if (!item.rotate) return { item, geometry, matrix: null };
  const quarter = item.rotate === 90 || item.rotate === 270;
  const width = quarter ? item.height : item.width;
  const height = quarter ? item.width : item.height;
  const left = geometry.originX + item.x;
  const bottom = geometry.originY + geometry.height - item.y - item.height;
  const right = left + item.width;
  const top = bottom + item.height;
  const matrix = {
    90: [0, 1, -1, 0, right, bottom],
    180: [-1, 0, 0, -1, right, top],
    270: [0, -1, 1, 0, left, top],
  }[item.rotate];
  return {
    item: { ...item, x: 0, y: 0, width, height },
    geometry: { originX: 0, originY: 0, width, height },
    matrix,
  };
}

// The part of the page a viewer shows (the CropBox, within the MediaBox), in
// top-left MediaBox points.
function visibleArea(page, geometry) {
  let crop = null;
  try {
    crop = page.getCropBox();
  } catch {
    crop = null;
  }
  if (!crop || ![crop.x, crop.y, crop.width, crop.height].every(Number.isFinite)) {
    return { x: 0, y: 0, width: geometry.width, height: geometry.height };
  }
  const left = Math.max(0, crop.x - geometry.originX);
  const right = Math.min(geometry.width, crop.x + crop.width - geometry.originX);
  const top = Math.max(0, geometry.originY + geometry.height - (crop.y + crop.height));
  const bottom = Math.min(geometry.height, geometry.originY + geometry.height - crop.y);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

// Vector marks drawn in the box: a tick, a cross or a filled square centred in
// it, or an ellipse around it for "circle one" answers.
function drawMark(page, item, geometry) {
  const left = geometry.originX + item.x;
  const bottom = geometry.originY + geometry.height - item.y - item.height;
  const side = Math.min(item.width, item.height);
  const stroke = Math.max(0.6, side * 0.12);
  const centerX = left + item.width / 2;
  const centerY = bottom + item.height / 2;
  if (item.mark === "circle") {
    const thickness = Math.max(0.6, side * 0.06);
    page.drawEllipse({
      x: centerX,
      y: centerY,
      xScale: Math.max(0.1, item.width / 2 - thickness / 2),
      yScale: Math.max(0.1, item.height / 2 - thickness / 2),
      borderColor: INK,
      borderWidth: thickness,
    });
    return;
  }
  const square = side * 0.8;
  const squareLeft = centerX - square / 2;
  const squareBottom = centerY - square / 2;
  if (item.mark === "fill") {
    page.drawRectangle({ x: squareLeft, y: squareBottom, width: square, height: square, color: INK });
    return;
  }
  const at = (u, v) => ({ x: squareLeft + u * square, y: squareBottom + v * square });
  const segments = item.mark === "cross"
    ? [[at(0.12, 0.12), at(0.88, 0.88)], [at(0.12, 0.88), at(0.88, 0.12)]]
    : [[at(0.1, 0.5), at(0.38, 0.18)], [at(0.38, 0.18), at(0.92, 0.88)]];
  for (const [start, end] of segments) {
    page.drawLine({ start, end, thickness: stroke, color: INK, lineCap: LineCapStyle.Round });
  }
}

// Draws normalized items onto an open document. `font` is the embedded Noto
// Sans (embedFlatFormFont), needed when any item has text. Every item is laid
// out before the first is drawn, so a refusal leaves the document untouched.
// Returns one report entry per item, in order.
export async function drawFlatFormItems(pdfDoc, items, { font = null } = {}) {
  const pages = pdfDoc.getPages();
  const plans = items.map((item, index) => {
    const page = pages[item.page - 1];
    if (!page) throw itemError(index, `page ${item.page} does not exist (the document has ${pages.length} pages).`);
    const geometry = getPageBoxGeometry(page);
    if (item.x + item.width > geometry.width + 1e-6 || item.y + item.height > geometry.height + 1e-6) {
      throw itemError(index, `the box falls outside page ${item.page} (${geometry.width.toFixed(0)}x${geometry.height.toFixed(0)} pt, top-left origin).`);
    }
    // A box outside the CropBox would be drawn but never shown.
    const visible = visibleArea(page, geometry);
    if (item.x < visible.x - 0.5 || item.y < visible.y - 0.5
      || item.x + item.width > visible.x + visible.width + 0.5 || item.y + item.height > visible.y + visible.height + 0.5) {
      throw itemError(index, `the box falls outside the visible part of page ${item.page} (its CropBox runs from (${visible.x.toFixed(0)}, ${visible.y.toFixed(0)}) to (${(visible.x + visible.width).toFixed(0)}, ${(visible.y + visible.height).toFixed(0)}), top-left origin), so it would not show.`);
    }
    const frame = turnedFrame(item, geometry);
    if (item.kind === "mark") return { item, page, geometry, frame, layout: null };
    if (!font) throw new Error("A text or date item needs the embedded font.");
    const missing = missingCharacters(font, item.value);
    if (missing.length > 0) {
      throw itemError(index, `the font has no glyph for ${missing.slice(0, 5).map(describeCharacter).join(", ")}. Latin, Vietnamese, Greek and Cyrillic text is supported.`);
    }
    const layout = layoutFlatFormText(font, frame.item);
    if (layout.refused) {
      const reasons = {
        short: `does not fit: the box is ${item.height} pt tall, too short for text even at ${FLAT_FORM_MIN_FONT_SIZE} pt; use a taller box${item.valign === "baseline" ? "" : ", or valign \"baseline\" if it is an answer line (descenders may then cross it)"}`,
        lines: `does not fit: its lines need more height than the box has even at ${FLAT_FORM_MIN_FONT_SIZE} pt; use a larger box or shorter text`,
        narrow: item.comb
          ? `has a character that does not fit its cell even at ${FLAT_FORM_MIN_FONT_SIZE} pt`
          : `does not fit the box's width even at ${FLAT_FORM_MIN_FONT_SIZE} pt; ${item.fit === "wrap" ? "use a larger box or shorter text" : "use fit \"wrap\", a wider box, or shorter text"}`,
        short_at_size: "is taller than the box at the requested size; use fit \"shrink\", a smaller font_size, or a taller box",
        narrow_at_size: "is wider than the box at the requested size; use fit \"shrink\" or \"wrap\", or a larger box",
      };
      throw itemError(index, `the ${item.kind} ${reasons[layout.refused]}.`);
    }
    return { item, page, geometry, frame, layout };
  });
  // Drawing a large call takes seconds; yield now and then so the worker's
  // memory monitor keeps hearing from it.
  const placed = [];
  let lastYield = performance.now();
  for (const [index, { item, page, frame, layout }] of plans.entries()) {
    if (performance.now() - lastYield > 25) {
      await new Promise(resolve => setImmediate(resolve));
      lastYield = performance.now();
    }
    if (frame.matrix) page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...frame.matrix));
    if (item.kind === "mark") drawMark(page, frame.item, frame.geometry);
    else drawText(page, font, frame.item, layout, frame.geometry);
    if (frame.matrix) page.pushOperators(popGraphicsState());
    if (item.kind === "mark") {
      placed.push({ index, kind: "mark", page: item.page, mark: item.mark });
      continue;
    }
    placed.push({
      index,
      kind: item.kind,
      page: item.page,
      // The start of the text, enough to check which item this is; the whole of
      // a long answer would only make the report heavy.
      text: previewOf(item.value),
      characters: codePoints(item.value),
      font_size: Math.round(layout.size * 10) / 10,
      lines: layout.lines.length,
      fit: layout.adjusted ? "shrunk" : "as_requested",
    });
  }
  return placed;
}
