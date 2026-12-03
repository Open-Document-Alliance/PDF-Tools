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
// letters such as "ị" into a base and a mark whose glyph carries no Unicode
// value, so the letter renders but copies and searches without its mark.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { LineCapStyle, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { getPageBoxGeometry } from "./helpers.js";

// Noto Sans Regular 2.015, hinted TrueType build. The unhinted build loses
// most of its glyph outlines when fontkit subsets it; this one does not
// (test/flat-form-font.test.js checks every outline survives).
export const FLAT_FORM_FONT_URL = new URL("../vendor/fonts/NotoSans-Regular.ttf", import.meta.url);
export const FLAT_FORM_FONT_SHA256 = "478c558ea716033cd60c03438f628dfa75694dcf6b5f6d505a2f05fd2b4f3823";
let fontBytesPromise = null;

// The shipped font, read once and checked against its pinned digest.
export function loadFlatFormFontBytes() {
  fontBytesPromise ??= fs.readFile(FLAT_FORM_FONT_URL).then(bytes => {
    if (createHash("sha256").update(bytes).digest("hex") !== FLAT_FORM_FONT_SHA256) {
      throw new Error("The bundled form font does not match its pinned digest; reinstall PDF Tools.");
    }
    return bytes;
  });
  fontBytesPromise.catch(() => { fontBytesPromise = null; });
  return fontBytesPromise;
}

export const FLAT_FORM_MAX_ITEMS = 300;
export const FLAT_FORM_MAX_TEXT_LENGTH = 1000;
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
const DATE_FORMAT = /^(?:YYYY|YY|MMMM|MMM|MM|M|DD|D|[ /.,-])+$/;
const TEXT_KEYS = ["value", "font_size", "fit", "align", "valign", "comb"];
const ITEM_KEYS = {
  text: ["kind", "page", "x", "y", "width", "height", ...TEXT_KEYS],
  date: ["kind", "page", "x", "y", "width", "height", ...TEXT_KEYS, "format"],
  mark: ["kind", "page", "x", "y", "width", "height", "mark"],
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
    const date = new Date(Date.UTC(year, month - 1, day));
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
  return items.map((raw, index) => {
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
      if (value.length > FLAT_FORM_MAX_TEXT_LENGTH) {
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
    if (comb !== null && [...value].length > comb) {
      throw itemError(index, `'value' has ${[...value].length} characters for ${comb} cells.`);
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
  });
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

// Breaks a value into lines that fit `maxWidth` at `size`, at spaces where it
// can and inside a word only when the word alone is too wide.
function wrapLines(font, value, size, maxWidth) {
  const lines = [];
  for (const paragraph of value.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/ +/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      let piece = "";
      for (const character of word) {
        if (piece && font.widthOfTextAtSize(piece + character, size) > maxWidth) {
          lines.push(piece);
          piece = "";
        }
        piece += character;
      }
      line = piece;
    }
    lines.push(line);
  }
  return lines;
}

function verticalMetrics(font, size) {
  const ascent = font.heightAtSize(size, { descender: false });
  const descent = Math.max(0, font.heightAtSize(size) - ascent);
  return { ascent, descent, lineHeight: size * 1.2 };
}

// Chooses the size and lines for a text item, or says why it cannot fit.
export function layoutFlatFormText(font, item) {
  const inset = Math.min(2, item.width * 0.1);
  const innerWidth = item.width - 2 * inset;
  const innerHeight = item.height;
  const cellWidth = item.comb ? item.width / item.comb : null;
  const requested = item.font_size ?? Math.min(item.height * 0.7, AUTO_FONT_SIZE_CAP);
  const start = Math.max(FLAT_FORM_MIN_FONT_SIZE, Math.min(requested, FLAT_FORM_MAX_FONT_SIZE));
  const fits = size => {
    const { ascent, descent, lineHeight } = verticalMetrics(font, size);
    if (item.comb) {
      const widest = Math.max(...[...item.value].map(character => font.widthOfTextAtSize(character, size)));
      return widest <= cellWidth * 0.9 && ascent + descent <= innerHeight ? { lines: [item.value] } : null;
    }
    const lines = item.fit === "wrap" ? wrapLines(font, item.value, size, innerWidth) : [item.value];
    const blockHeight = ascent + descent + (lines.length - 1) * lineHeight;
    if (blockHeight > innerHeight + 1e-6) return null;
    if (lines.some(line => font.widthOfTextAtSize(line, size) > innerWidth + 1e-6)) return null;
    return { lines };
  };
  const first = fits(start);
  if (first) return { size: start, lines: first.lines, adjusted: false };
  if (item.fit !== "none") {
    // Largest size that fits, to a tenth of a point.
    let low = FLAT_FORM_MIN_FONT_SIZE;
    let high = start;
    let best = fits(low) ? { size: low, ...fits(low) } : null;
    if (best) {
      for (let step = 0; step < 24 && high - low > 0.1; step += 1) {
        const middle = (low + high) / 2;
        const attempt = fits(middle);
        if (attempt) {
          low = middle;
          best = { size: middle, ...attempt };
        } else {
          high = middle;
        }
      }
      const size = Math.floor(best.size * 10) / 10;
      return { size, lines: fits(size)?.lines ?? best.lines, adjusted: true };
    }
  }
  return null;
}

function textOrigin(font, item, layout, geometry) {
  const { ascent, descent, lineHeight } = verticalMetrics(font, layout.size);
  const bottom = geometry.originY + geometry.height - item.y - item.height;
  const top = bottom + item.height;
  const blockHeight = ascent + descent + (layout.lines.length - 1) * lineHeight;
  let firstBaseline;
  if (item.valign === "top") firstBaseline = top - ascent;
  else if (item.valign === "bottom") firstBaseline = bottom + descent + (layout.lines.length - 1) * lineHeight;
  else if (item.valign === "baseline") {
    // Sits just above an answer line drawn along the box's bottom edge.
    firstBaseline = bottom + Math.max(1, layout.size * 0.15) + (layout.lines.length - 1) * lineHeight;
  } else firstBaseline = bottom + (item.height + blockHeight) / 2 - ascent;
  return { left: geometry.originX + item.x, firstBaseline, lineHeight };
}

function drawText(page, font, item, layout, geometry) {
  const { left, firstBaseline, lineHeight } = textOrigin(font, item, layout, geometry);
  if (item.comb) {
    const cellWidth = item.width / item.comb;
    [...item.value].forEach((character, cell) => {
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
  const inset = Math.min(2, item.width * 0.1);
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
export function drawFlatFormItems(pdfDoc, items, { font = null } = {}) {
  const pages = pdfDoc.getPages();
  const plans = items.map((item, index) => {
    const page = pages[item.page - 1];
    if (!page) throw itemError(index, `page ${item.page} does not exist (the document has ${pages.length} pages).`);
    const geometry = getPageBoxGeometry(page);
    if (item.x + item.width > geometry.width + 1e-6 || item.y + item.height > geometry.height + 1e-6) {
      throw itemError(index, `the box falls outside page ${item.page} (${geometry.width.toFixed(0)}x${geometry.height.toFixed(0)} pt, top-left origin).`);
    }
    if (item.kind === "mark") return { item, page, geometry, layout: null };
    if (!font) throw new Error("A text or date item needs the embedded font.");
    const missing = missingCharacters(font, item.value);
    if (missing.length > 0) {
      throw itemError(index, `the font has no glyph for ${missing.slice(0, 5).map(describeCharacter).join(", ")}. Latin, Vietnamese, Greek and Cyrillic text is supported.`);
    }
    const layout = layoutFlatFormText(font, item);
    if (!layout) {
      const reason = item.fit === "none"
        ? "does not fit at the requested size; use fit \"shrink\" or \"wrap\", or a larger box"
        : item.comb
          ? `has a character that does not fit its cell even at ${FLAT_FORM_MIN_FONT_SIZE} pt`
          : `does not fit even at ${FLAT_FORM_MIN_FONT_SIZE} pt; ${item.fit === "wrap" ? "use a larger box" : "use fit \"wrap\" or a larger box"}`;
      throw itemError(index, `the ${item.kind} ${reason}.`);
    }
    return { item, page, geometry, layout };
  });
  return plans.map(({ item, page, geometry, layout }, index) => {
    if (item.kind === "mark") {
      drawMark(page, item, geometry);
      return { index, kind: "mark", page: item.page, mark: item.mark };
    }
    drawText(page, font, item, layout, geometry);
    return {
      index,
      kind: item.kind,
      page: item.page,
      text: item.value,
      font_size: Math.round(layout.size * 10) / 10,
      lines: layout.lines.length,
      fit: layout.adjusted ? "shrunk" : "as_requested",
    };
  });
}
