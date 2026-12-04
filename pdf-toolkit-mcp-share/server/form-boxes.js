// Finds the places to write, tick or sign on a flat form (one without
// fillable fields), from what the page itself prints: ruled boxes and cells,
// answer lines, rows of comb cells, checkbox squares and glyphs, underscore
// runs, and the labels around them. Pure: it takes each page's text items and
// vector evidence (layout-extraction's deriveOperatorEvidence) in the PDF.js
// viewport space, and returns boxes in the canonical top-left, MediaBox-relative
// space that fill_flat_form and apply_text take. It does not read the PDF.
//
// Shared by the local PDF.js worker and the hosted service.

const TOLERANCE = 1.5;
const MIN_LINE = 24;
const MIN_SHORT_LINE = 9;
const CHECKBOX_MIN = 4;
const CHECKBOX_MAX = 22;
const COMB_CELL_MAX = 26;
const ANSWER_LINE_HEIGHT = 12;
const LABEL_LEFT_REACH = 180;
const OFFICIAL_USE = /\b(official use|office use|for (?:irs|hmrc|agency|office|official|department|staff)\b[^.]{0,20}\buse|staff only|do not write|leave blank)\b/i;
const DATE_LABEL = /\b(date|dated|dob|d\.o\.b|dd\s*[/.-]?\s*mm|mm\s*[/.-]?\s*dd|yyyy|fecha|dyddiad|datum)\b/i;
const SIGNATURE_LABEL = /\b(signatures?|sign here|signed|signers?|firmas?|llofnod(?:ion)?|unterschrift(?:en)?)\b/i;
// A signature and a date asked for together ("Signature and date", "Date &
// signature", "Fecha y firma", "Llofnod a dyddiad") are one place to sign.
const SIGNATURE_WORD = "(?:signatures?|firmas?|llofnod(?:ion)?|unterschrift(?:en)?)";
const DATE_WORD = "(?:date|fecha|dyddiad|datum)";
const JOINED = "\\s*(?:and|&|/|y|a|ac|und)\\s*";
const SIGNATURE_AND_DATE = new RegExp(`\\b${SIGNATURE_WORD}${JOINED}${DATE_WORD}\\b|\\b${DATE_WORD}${JOINED}${SIGNATURE_WORD}\\b`, "i");
// The date of a signature is a date ("Signature date", "Date of signature",
// "Date signed", "Fecha de firma", "Dyddiad llofnodi").
const DATE_OF_SIGNATURE = /\b(?:signature\s+date|date\s+(?:of\s+)?(?:signature|signing)|date\s+signed|fecha\s+(?:de\s+(?:la\s+)?)?firma|dyddiad\s+llofnod\w*|unterschriftsdatum)\b/i;
// Underscore blanks: matching them and splitting a run of text at them must
// use the same pattern, or the words between blanks shift.
const BLANK_RUN = /_{3,}/g;
const CHECKBOX_GLYPHS = /[☐□❏❑▢⬜❒]/u;

const round = value => Math.round(value * 10) / 10;

function mergeSegments(segments, orientation) {
  const along = orientation === "h" ? ["x1", "x2"] : ["y1", "y2"];
  const across = orientation === "h" ? "y1" : "x1";
  const sorted = segments
    .map(segment => ({
      pos: segment[across],
      from: Math.min(segment[along[0]], segment[along[1]]),
      to: Math.max(segment[along[0]], segment[along[1]]),
    }))
    .sort((left, right) => left.pos - right.pos || left.from - right.from);
  // Joins segments on the same rule only where their spans overlap or touch.
  const merged = [];
  for (const segment of sorted) {
    const joined = merged.find(candidate => Math.abs(candidate.pos - segment.pos) <= TOLERANCE * 0.7
      && segment.from <= candidate.to + TOLERANCE && segment.to >= candidate.from - TOLERANCE);
    if (joined) {
      joined.to = Math.max(joined.to, segment.to);
      joined.from = Math.min(joined.from, segment.from);
    } else {
      merged.push({ ...segment });
    }
  }
  return merged;
}

// Every printed rule, horizontal and vertical, from stroked or filled lines and
// from the edges of ruled rectangles. A thin filled bar counts as a rule.
function collectRules({ segments = [], rects = [] }) {
  const horizontal = [];
  const vertical = [];
  for (const segment of segments) {
    if (segment.orientation === "horizontal") horizontal.push({ x1: segment.x1, x2: segment.x2, y1: segment.y1 });
    else if (segment.orientation === "vertical") vertical.push({ y1: segment.y1, y2: segment.y2, x1: segment.x1 });
  }
  for (const rect of rects) {
    // A clip path is never printed, and a filled shape without a stroke is
    // shading or a band unless it is thin enough to be a rule.
    if (rect.verb === "clip" || rect.verb === "none") continue;
    const bar = Math.min(rect.width, rect.height) <= 2.5
      || (rect.verb === "fill" && Math.min(rect.width, rect.height) <= 6
        && Math.max(rect.width, rect.height) >= 4 * Math.min(rect.width, rect.height));
    if (bar && rect.width >= rect.height && rect.width >= 3) {
      horizontal.push({ x1: rect.x, x2: rect.x + rect.width, y1: rect.y + rect.height / 2 });
    } else if (bar && rect.height >= 3) {
      vertical.push({ y1: rect.y, y2: rect.y + rect.height, x1: rect.x + rect.width / 2 });
    } else if (rect.verb === "stroke") {
      horizontal.push({ x1: rect.x, x2: rect.x + rect.width, y1: rect.y });
      horizontal.push({ x1: rect.x, x2: rect.x + rect.width, y1: rect.y + rect.height });
      vertical.push({ y1: rect.y, y2: rect.y + rect.height, x1: rect.x });
      vertical.push({ y1: rect.y, y2: rect.y + rect.height, x1: rect.x + rect.width });
    }
  }
  return { horizontal: mergeSegments(horizontal, "h"), vertical: mergeSegments(vertical, "v") };
}

// The smallest closed cells the rules enclose: for each horizontal rule, the
// verticals hanging from it, and between each neighbouring pair the first
// horizontal rule below that closes the cell.
function findCells(rules) {
  const { horizontal, vertical } = rules;
  const cells = [];
  const seen = new Set();
  for (const top of horizontal) {
    const hanging = vertical
      .filter(rule => rule.pos >= top.from - TOLERANCE && rule.pos <= top.to + TOLERANCE
        && rule.from <= top.pos + TOLERANCE && rule.to > top.pos + 2)
      .sort((left, right) => left.pos - right.pos);
    for (let index = 0; index + 1 < hanging.length; index += 1) {
      const left = hanging[index];
      const right = hanging[index + 1];
      if (right.pos - left.pos < 2) continue;
      const reach = Math.min(left.to, right.to);
      const bottom = horizontal
        .filter(rule => rule.pos > top.pos + 2 && rule.pos <= reach + TOLERANCE
          && rule.from <= left.pos + TOLERANCE && rule.to >= right.pos - TOLERANCE)
        .sort((first, second) => first.pos - second.pos)[0];
      if (!bottom) continue;
      const cell = { x: left.pos, y: top.pos, width: right.pos - left.pos, height: bottom.pos - top.pos };
      const key = [cell.x, cell.y, cell.width, cell.height].map(round).join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      cells.push(cell);
    }
  }
  return cells;
}

// Rows bounded only by a rule above and a rule below, as many printed forms
// draw them (no side borders), split by any vertical rule that crosses them.
function findBands(rules) {
  const { horizontal, vertical } = rules;
  const bands = [];
  for (const top of horizontal) {
    const bottom = horizontal
      .filter(rule => rule.pos > top.pos + 7 && rule.pos - top.pos <= 80
        && Math.min(rule.to, top.to) - Math.max(rule.from, top.from) >= 0.5 * (top.to - top.from))
      .sort((first, second) => first.pos - second.pos)[0];
    if (!bottom) continue;
    const from = Math.max(top.from, bottom.from);
    const to = Math.min(top.to, bottom.to);
    if (to - from < 20) continue;
    const height = bottom.pos - top.pos;
    const splits = vertical
      .filter(rule => rule.pos > from + 2 && rule.pos < to - 2
        && Math.min(rule.to, bottom.pos) - Math.max(rule.from, top.pos) >= height * 0.7)
      .map(rule => rule.pos)
      .sort((first, second) => first - second);
    const edges = [from, ...splits, to];
    for (let index = 0; index + 1 < edges.length; index += 1) {
      if (edges[index + 1] - edges[index] >= 8) {
        bands.push({ x: edges[index], y: top.pos, width: edges[index + 1] - edges[index], height, open: true });
      }
    }
  }
  return bands;
}

const contains = (box, item, slack = 0.5) => item.x >= box.x - slack && item.y >= box.y - slack
  && item.x + item.width <= box.x + box.width + slack && item.y + item.height <= box.y + box.height + slack;
const overlapX = (left, right) => Math.max(0, Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x));
const overlapY = (left, right) => Math.max(0, Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y));
const intersectionArea = (left, right) => overlapX(left, right) * overlapY(left, right);
const area = box => box.width * box.height;

function textInside(box, text) {
  return text.filter(item => intersectionArea(box, item) > 0.5 * area(item));
}

function cleanLabel(value) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/g, " ").replace(/[_.\s:]+$/u, "").replace(/^[\s:]+/, "").trim().slice(0, 120);
}

// Nearest text that names a box: inside its top-left, to its left on the same
// line, above it, or (for an answer line) just below it.
function labelFor(box, text, { line = false } = {}) {
  const middle = box.y + box.height / 2;
  const left = text
    .filter(item => item.x + item.width <= box.x + 2 && box.x - (item.x + item.width) <= LABEL_LEFT_REACH
      && item.y <= middle + 2 && item.y + item.height >= middle - 2 - (line ? box.height / 2 : 0))
    .sort((first, second) => (box.x - first.x - first.width) - (box.x - second.x - second.width))[0];
  if (left) return cleanLabel(left.text);
  const above = text
    .filter(item => item.y + item.height <= box.y + 2 && box.y - (item.y + item.height) <= 16
      && overlapX(item, box) > 0)
    .sort((first, second) => (box.y - first.y - first.height) - (box.y - second.y - second.height))[0];
  if (above) return cleanLabel(above.text);
  if (line) {
    const below = text
      .filter(item => item.y >= box.y + box.height - 1 && item.y - (box.y + box.height) <= 12 && overlapX(item, box) > 0)
      .sort((first, second) => first.y - second.y)[0];
    if (below) return cleanLabel(below.text);
  }
  return "";
}

// A signature asked for with its date is a signature, the date of a
// signature is a date, and otherwise the keyword that comes first types the
// box.
function kindFor(label, fallback) {
  if (SIGNATURE_AND_DATE.test(label)) return "signature";
  if (DATE_OF_SIGNATURE.test(label)) return "date";
  const date = label.search(DATE_LABEL);
  const signature = label.search(SIGNATURE_LABEL);
  if (signature >= 0 && (date < 0 || signature <= date)) return "signature";
  if (date >= 0) return "date";
  return fallback;
}

// Groups runs of equal, small, empty cells that touch on one row into comb
// fields. A gap between cells ends a group, so DD | MM | YYYY stay apart.
function groupCombs(cells) {
  const byRow = new Map();
  for (const cell of cells) {
    const key = `${Math.round(cell.y)}:${Math.round(cell.height)}`;
    if (!byRow.has(key)) byRow.set(key, []);
    byRow.get(key).push(cell);
  }
  const combs = [];
  const grouped = new Set();
  for (const row of byRow.values()) {
    row.sort((left, right) => left.x - right.x);
    let run = [row[0]];
    const flush = () => {
      if (run.length >= 2) {
        const widths = run.map(cell => cell.width);
        const average = widths.reduce((sum, width) => sum + width, 0) / widths.length;
        if (widths.every(width => Math.abs(width - average) <= Math.max(1.5, average * 0.2))) {
          combs.push(run);
          for (const cell of run) grouped.add(cell);
        }
      }
    };
    for (let index = 1; index < row.length; index += 1) {
      const previous = run.at(-1);
      const cell = row[index];
      const gap = cell.x - (previous.x + previous.width);
      // Cells touch, or sit apart by the same small gap all along the run.
      const runGap = run.length >= 2 ? run[1].x - (run[0].x + run[0].width) : null;
      const steady = runGap === null
        ? gap >= -TOLERANCE && gap <= Math.max(TOLERANCE, previous.width * 0.35)
        : Math.abs(gap - runGap) <= TOLERANCE;
      if (steady) run.push(cell);
      else {
        flush();
        run = [cell];
      }
    }
    flush();
  }
  return { combs, grouped };
}

// Detects the answer boxes on one page. `text` items and every geometry are
// top-left viewport points: { text, x, y, width, height } for text,
// { orientation, x1, y1, x2, y2 } for segments, { x, y, width, height } for
// rects. Returns boxes in that same space.
export function detectPageAnswerBoxes({ text = [], segments = [], rects = [], rasterSegments = [], pageWidth = null }) {
  // Rotated print (margin notes) has no usable horizontal box; leave it out.
  const words = text.filter(item => typeof item.text === "string" && item.text.trim()
    && item.width > 0 && item.height > 0 && !item.rotated);
  const bodySize = median(words.map(item => item.height)) ?? 9;
  // Touching letters in bold or tight type form long dark runs in a render;
  // a raster rule that runs through text is the text.
  const throughText = segment => {
    const box = segment.orientation === "horizontal"
      ? { x: Math.min(segment.x1, segment.x2), y: segment.y1 - 0.5, width: Math.abs(segment.x2 - segment.x1), height: 1 }
      : { x: segment.x1 - 0.5, y: Math.min(segment.y1, segment.y2), width: 1, height: Math.abs(segment.y2 - segment.y1) };
    const length = Math.max(box.width, box.height);
    const covered = words
      .filter(item => segment.orientation === "horizontal"
        ? segment.y1 > item.y + item.height * 0.15 && segment.y1 < item.y + item.height - 0.3
        : segment.x1 > item.x + 0.5 && segment.x1 < item.x + item.width - 0.5)
      .reduce((sum, item) => sum + (segment.orientation === "horizontal" ? overlapX(item, box) : overlapY(item, box)), 0);
    return covered >= length * 0.5;
  };
  const rules = collectRules({ segments: [...segments, ...rasterSegments.filter(segment => !throughText(segment))], rects });
  // A rule set against a heading (text clearly larger than the body) divides
  // sections; one spanning the page is a border.
  const headings = words.filter(item => item.height >= bodySize * 1.3);
  rules.horizontal = rules.horizontal.filter(rule => {
    if (pageWidth !== null && rule.from <= pageWidth * 0.04 && rule.to >= pageWidth * 0.96) return false;
    return !headings.some(item => overlapX(item, { x: rule.from, width: rule.to - rule.from }) > 0
      && ((item.y >= rule.pos - 1 && item.y - rule.pos <= 10) || (rule.pos >= item.y + item.height - 1 && rule.pos - (item.y + item.height) <= 6)));
  });
  const closed = findCells(rules);
  // Open rows count only where no closed cell already covers them.
  const cells = [...closed, ...findBands(rules).filter(band => !closed.some(cell => intersectionArea(cell, band) > 0.5 * area(band)
    || intersectionArea(cell, band) > 0.5 * area(cell)))];
  const boxes = [];

  // Cells: drop frames that enclose other cells, and cells full of print.
  const innermost = cells.filter(cell => !cells.some(other => other !== cell
    && contains(cell, other, 0.5) && area(other) < area(cell) * 0.95));
  const answerCells = [];
  for (const cell of innermost) {
    if (cell.width < CHECKBOX_MIN || cell.height < CHECKBOX_MIN) continue;
    const inside = textInside(cell, words);
    // One printed character in a small cell is a hint (a D, M or Y in a date
    // comb), not an answer.
    const hint = cell.width <= COMB_CELL_MAX && inside.length === 1 && [...inside[0].text.trim()].length === 1;
    // An open row is an answer only when it carries its own label; an empty
    // one is the gap between other rows.
    if (cell.open && (inside.length === 0 || hint)) continue;
    if (inside.length === 0 || hint) {
      answerCells.push({ cell, label: null, hint, frame: cell });
      continue;
    }
    // A label printed in the cell's top band leaves the rest to write in.
    const labelBottom = Math.max(...inside.map(item => item.y + item.height));
    const labelTop = Math.min(...inside.map(item => item.y));
    const remaining = cell.y + cell.height - labelBottom;
    if (labelTop - cell.y <= Math.max(4, cell.height * 0.35) && remaining >= 7 && cell.width >= 30) {
      answerCells.push({
        frame: cell,
        cell: { x: cell.x, y: labelBottom + 0.5, width: cell.width, height: remaining - 0.5 },
        label: cleanLabel(inside.sort((first, second) => first.y - second.y || first.x - second.x).map(item => item.text).join(" ")),
      });
      continue;
    }
    // A label on the left of a wide cell, with room after it. (An open row
    // counts only with its label printed in its top band, as above.)
    if (cell.open) continue;
    const labelRight = Math.max(...inside.map(item => item.x + item.width));
    if (cell.x + cell.width - labelRight >= Math.max(40, cell.width * 0.35) && inside.every(item => item.x - cell.x < cell.width * 0.5)) {
      answerCells.push({
        frame: cell,
        cell: { x: labelRight + 2, y: cell.y, width: cell.x + cell.width - labelRight - 2, height: cell.height },
        label: cleanLabel(inside.map(item => item.text).join(" ")),
      });
    }
  }
  const smallEmpty = answerCells.filter(({ cell, label }) => label === null && cell.width <= COMB_CELL_MAX && cell.height <= 30);
  const { combs, grouped } = groupCombs(smallEmpty.map(({ cell }) => cell));
  for (const run of combs) {
    const box = { x: run[0].x, y: run[0].y, width: run.at(-1).x + run.at(-1).width - run[0].x, height: run[0].height };
    const label = labelFor(box, words);
    boxes.push({ kind: "comb", ...box, cells: run.length, label, source: "ruled_cells" });
  }
  for (const { cell, label, hint } of answerCells) {
    if (grouped.has(cell)) continue;
    // A lone character in a small cell outside a comb is printed (a line
    // number), so the cell is not an answer.
    if (hint) continue;
    const square = cell.width >= CHECKBOX_MIN && cell.width <= CHECKBOX_MAX && cell.height >= CHECKBOX_MIN
      && cell.height <= CHECKBOX_MAX && cell.width / cell.height >= 0.6 && cell.width / cell.height <= 1.6;
    if (square && label === null) {
      boxes.push({ kind: "checkbox", ...cell, label: checkboxLabel(cell, words), source: "ruled_square" });
      continue;
    }
    if (cell.height < 7 || cell.width < 14) continue;
    const name = label ?? labelFor(cell, words);
    boxes.push({ kind: kindFor(name, "text"), ...cell, label: name, source: label === null ? "ruled_cell" : "ruled_cell_with_label" });
  }

  // Answer lines: horizontal rules that are not a cell edge and have no print
  // sitting on them. Open rows count as cells only where one was taken as an
  // answer.
  const edgeCells = [...closed, ...answerCells.filter(({ frame }) => frame.open).map(({ frame }) => frame)];
  for (const rule of rules.horizontal) {
    const length = rule.to - rule.from;
    if (length < MIN_SHORT_LINE) continue;
    // A short blank counts only when its statement follows it on the line
    // ("___ I can lift 45 pounds").
    let shortLabel = null;
    if (length < MIN_LINE) {
      const next = words
        .filter(item => item.x >= rule.to - 1 && item.x - rule.to <= 12
          && item.y + item.height >= rule.pos - 6 && item.y + item.height <= rule.pos + 4)
        .sort((first, second) => first.x - second.x)[0];
      if (!next) continue;
      shortLabel = cleanLabel(next.text);
    }
    // A rule that is the top or bottom edge of a row of cells, taken together.
    const edgeCover = edgeCells
      .filter(cell => Math.abs(cell.y - rule.pos) <= TOLERANCE || Math.abs(cell.y + cell.height - rule.pos) <= TOLERANCE)
      .reduce((covered, cell) => covered + overlapX(cell, { x: rule.from, width: length }), 0);
    if (edgeCover >= length * 0.6) continue;
    const insideCell = cells.some(cell => rule.pos > cell.y + TOLERANCE && rule.pos < cell.y + cell.height - TOLERANCE
      && rule.from >= cell.x - TOLERANCE && rule.to <= cell.x + cell.width + TOLERANCE && area(cell) < 40_000);
    const span = { x: rule.from, width: length };
    // Print resting on the rule (a table row, an underlined sentence) makes it
    // part of the text, unless it is only a small prefix such as "$".
    // Rules closer together than a line of handwriting are a printed table.
    const ruledAbove = rules.horizontal.some(other => other !== rule && other.pos < rule.pos - 0.5
      && rule.pos - other.pos < 9.5 && Math.min(other.to, rule.to) - Math.max(other.from, rule.from) >= 0.5 * length);
    if (ruledAbove) continue;
    // A leader runs from a question to its line number ("5", "6a", ©); the
    // answer goes after the number, not on the leader.
    if (length >= MIN_LINE) {
      const ending = words.find(item => item.x >= rule.to - 1 && item.x - rule.to <= 6
        && item.y + item.height >= rule.pos - 8 && item.y <= rule.pos + 2
        && /^(?:\d{1,2}[a-z]?|[A-Za-z]|[\u00a9\u25b6\u25ba\u2192\u2794>])$/u.test(item.text.trim()));
      if (ending) continue;
    }
    // A rule across most of the page divides sections unless a label sits on
    // its own line.
    if (pageWidth !== null && length >= pageWidth * 0.6) {
      const middle = rule.pos - 6;
      const besideLabel = words.some(item => item.x + item.width <= rule.from + 2 && rule.from - (item.x + item.width) <= 60
        && item.y <= middle + 4 && item.y + item.height >= middle - 4);
      if (!besideLabel) continue;
    }
    const printedOn = words
      .filter(item => overlapX(item, span) > 0 && item.y + item.height <= rule.pos + 2 && rule.pos - (item.y + item.height) <= 9)
      .reduce((covered, item) => covered + overlapX(item, span), 0);
    if (printedOn >= length * 0.3) continue;
    const ceiling = words
      .filter(item => overlapX(item, span) > 0 && item.y + item.height <= rule.pos)
      .map(item => item.y + item.height)
      .reduce((max, value) => Math.max(max, value), rule.pos - ANSWER_LINE_HEIGHT);
    const height = Math.max(6, rule.pos - Math.max(ceiling, rule.pos - ANSWER_LINE_HEIGHT));
    if (insideCell && height < 6) continue;
    const box = { x: rule.from, y: rule.pos - height, width: length, height };
    const label = shortLabel ?? labelFor(box, words, { line: true });
    boxes.push({ kind: kindFor(label, "text"), ...box, label, line: true, source: "answer_line" });
  }

  // Underscore runs and checkbox glyphs printed as text.
  for (const item of words) {
    const characters = [...item.text];
    const perCharacter = item.width / Math.max(1, characters.length);
    // Each blank in a run of text takes only its own words: those since the
    // previous blank ("Signature ____ Date ____"), or, when the run starts
    // with a blank and ends with words, those up to the next one ("____ Yes
    // ____ No"). A blank whose own words are only punctuation ("___/___",
    // "( ____ ) ____ - ____") continues the blank before it.
    const blanks = [...item.text.matchAll(BLANK_RUN)];
    const between = item.text.split(BLANK_RUN);
    const trailing = between.length > 1 && cleanLabel(between[0]) === "" && cleanLabel(between.at(-1)) !== "";
    let previous = null;
    let blankIndex = -1;
    for (const match of blanks) {
      blankIndex += 1;
      const start = [...item.text.slice(0, match.index)].length;
      const box = {
        x: item.x + start * perCharacter,
        y: item.y + item.height - ANSWER_LINE_HEIGHT,
        width: match[0].length * perCharacter,
        height: ANSWER_LINE_HEIGHT,
      };
      // Average character width only estimates where the run sits; a rule
      // the page prints (or a render shows) along the text's baseline under
      // that estimate gives its real extent.
      const baselineY = item.y + item.height;
      const measuredRule = rules.horizontal
        .filter(rule => Math.abs(rule.pos - baselineY) <= 3
          && overlapX({ x: rule.from, width: rule.to - rule.from }, box) > 0
          && rule.from >= item.x - 2 && rule.to <= item.x + item.width + 2)
        .sort((first, second) => (second.to - second.from) - (first.to - first.from))[0];
      if (measuredRule) {
        box.x = measuredRule.from;
        box.width = measuredRule.to - measuredRule.from;
      }
      if (box.width < 12) continue;
      const ownWords = trailing ? between[blankIndex + 1] : between[blankIndex];
      const wordless = ownWords.trim() !== "" && !/[\p{L}\p{N}]/u.test(ownWords);
      // An opening bracket or dash before a blank belongs to the blank.
      const own = cleanLabel(ownWords.replace(/[\s([{\-\u2013]+$/u, ""));
      const blank = wordless && previous
        ? { kind: previous.kind, ...box, label: previous.label, line: true, source: "underscores" }
        : (() => {
          const label = (wordless ? "" : own) || labelFor(box, words.filter(other => other !== item), { line: true });
          return { kind: kindFor(label, "text"), ...box, label, line: true, source: "underscores" };
        })();
      boxes.push(blank);
      previous = blank;
    }
    characters.forEach((character, index) => {
      if (!CHECKBOX_GLYPHS.test(character)) return;
      // The square's ink sits on the baseline, centred in the glyph's advance.
      const side = Math.min(item.height * 0.8, perCharacter * 0.78);
      const box = {
        x: item.x + index * perCharacter + (perCharacter - side) / 2,
        y: item.y + item.height - side,
        width: side,
        height: side,
      };
      const after = cleanLabel(item.text.slice(index + 1).split(/[☐□❏❑▢⬜❒]/u)[0]);
      boxes.push({ kind: "checkbox", ...box, label: after || checkboxLabel(box, words), source: "checkbox_glyph" });
    });
    for (const match of item.text.matchAll(/\[\s?\]/g)) {
      const start = [...item.text.slice(0, match.index)].length;
      const box = { x: item.x + start * perCharacter, y: item.y, width: match[0].length * perCharacter, height: item.height };
      const after = cleanLabel(item.text.slice(match.index + match[0].length).split(/\[\s?\]/)[0]);
      boxes.push({ kind: "checkbox", ...box, label: after || checkboxLabel(box, words), source: "checkbox_brackets" });
    }
  }

  return dropOfficialUse(dedupe(boxes), words);
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

// The option a checkbox stands for: the text just after it on its line, or
// just before it.
function checkboxLabel(box, words) {
  const middle = box.y + box.height / 2;
  const sameLine = words.filter(item => item.y <= middle + 3 && item.y + item.height >= middle - 3);
  const after = sameLine
    .filter(item => item.x >= box.x + box.width - 1 && item.x - (box.x + box.width) <= 40)
    .sort((first, second) => first.x - second.x)[0];
  if (after) return cleanLabel(after.text);
  const before = sameLine
    .filter(item => item.x + item.width <= box.x + 1 && box.x - (item.x + item.width) <= 40)
    .sort((first, second) => second.x - first.x)[0];
  return before ? cleanLabel(before.text) : "";
}

// Confidence: the share of boxes of each kind of evidence (labelled or not)
// that matched a hand-annotated box of the same kind on the six tuning forms,
// smoothed as (matched + 1) / (found + 2) and capped at 0.95. It ranks boxes;
// it is not a probability for a new form, and on the four held-out forms the
// same kinds scored lower (recorded in test/fixtures/eval/flat-forms). Kinds
// never seen on the tuning forms get 0.5, meaning unmeasured.
const CONFIDENCE = {
  ruled_cells: [0.95, 0.95],
  ruled_square: [0.93, 0.6],
  checkbox_glyph: [0.95, 0.95],
  checkbox_brackets: [0.5, 0.5],
  ruled_cell: [0.71, 0.75],
  ruled_cell_with_label: [0.62, 0.62],
  underscores: [0.57, 0.8],
  answer_line: [0.75, 0.33],
};

export function boxConfidence(box) {
  const [labelled, unlabelled] = CONFIDENCE[box.source] ?? [0.5, 0.5];
  return box.label ? labelled : unlabelled;
}

const PRIORITY = { ruled_cells: 6, ruled_square: 5, ruled_cell_with_label: 5, ruled_cell: 4, checkbox_glyph: 4, checkbox_brackets: 4, answer_line: 3, underscores: 2 };

function dedupe(boxes) {
  const ordered = [...boxes].sort((left, right) => (PRIORITY[right.source] ?? 0) - (PRIORITY[left.source] ?? 0));
  const kept = [];
  for (const box of ordered) {
    const clash = kept.some(other => {
      const shared = intersectionArea(box, other);
      return shared > 0.5 * Math.min(area(box), area(other));
    });
    if (!clash) kept.push(box);
  }
  return kept.sort((left, right) => left.y - right.y || left.x - right.x);
}

// Areas a form reserves for its own staff are not answers.
function dropOfficialUse(boxes, words) {
  const headings = words.filter(item => OFFICIAL_USE.test(item.text));
  if (headings.length === 0) return boxes;
  // The heading's own column, from the heading down until the next text that
  // is not part of it.
  const zones = headings.map(item => {
    const next = words
      .filter(other => other !== item && other.y > item.y + item.height + 1
        && overlapX(other, item) > 0 && !OFFICIAL_USE.test(other.text) && other.text.trim().length > 3)
      .sort((first, second) => first.y - second.y)[0];
    const bottom = next ? next.y : item.y + 160;
    return { x: item.x - 12, y: item.y, width: item.width + 24, height: Math.min(160, bottom - item.y) };
  });
  return boxes.filter(box => !OFFICIAL_USE.test(box.label ?? "")
    && !zones.some(zone => intersectionArea(box, zone) > 0.6 * area(box)));
}

// Rules found in a rendered page: long, thin runs of dark pixels, horizontal
// and vertical. They catch boxes and lines a form paints as images, or that a
// scan contains, which carry no vector evidence. `rgba` is the page rendered on
// white at `scale` pixels per viewport point; segments come back in viewport
// points, like layout-extraction's ruling segments.
export function rasterRules(rgba, widthPx, heightPx, scale, {
  darkBelow = 205,
  minLengthPt = 10,
  maxThicknessPt = 3,
} = {}) {
  const dark = new Uint8Array(widthPx * heightPx);
  for (let index = 0, pixel = 0; pixel < dark.length; pixel += 1, index += 4) {
    const luminance = 0.299 * rgba[index] + 0.587 * rgba[index + 1] + 0.114 * rgba[index + 2];
    dark[pixel] = luminance < darkBelow ? 1 : 0;
  }
  const minLength = Math.max(4, Math.round(minLengthPt * scale));
  const maxThickness = Math.max(2, Math.round(maxThicknessPt * scale));
  const bands = (outer, inner, at) => {
    const found = [];
    let open = [];
    for (let line = 0; line < outer; line += 1) {
      const runs = [];
      let start = -1;
      for (let position = 0; position <= inner; position += 1) {
        const on = position < inner && at(line, position);
        if (on && start < 0) start = position;
        else if (!on && start >= 0) {
          if (position - start >= minLength) runs.push([start, position]);
          start = -1;
        }
      }
      const next = [];
      for (const [from, to] of runs) {
        const band = open.find(candidate => candidate.last === line - 1 && from < candidate.to && to > candidate.from);
        if (band) {
          band.last = line;
          band.from = Math.min(band.from, from);
          band.to = Math.max(band.to, to);
          next.push(band);
        } else {
          next.push({ first: line, last: line, from, to });
        }
      }
      for (const band of open) if (!next.includes(band)) found.push(band);
      open = [...new Set(next)];
    }
    found.push(...open);
    return found.filter(band => band.last - band.first + 1 <= maxThickness);
  };
  const segments = [];
  for (const band of bands(heightPx, widthPx, (row, column) => dark[row * widthPx + column] === 1)) {
    const y = (band.first + band.last + 1) / 2 / scale;
    segments.push({ orientation: "horizontal", x1: band.from / scale, y1: y, x2: band.to / scale, y2: y });
  }
  for (const band of bands(widthPx, heightPx, (column, row) => dark[row * widthPx + column] === 1)) {
    const x = (band.first + band.last + 1) / 2 / scale;
    segments.push({ orientation: "vertical", x1: x, y1: band.from / scale, x2: x, y2: band.to / scale });
  }
  return segments;
}

// Maps a top-left viewport box back to the canonical top-left, MediaBox-
// relative space: invert the viewport transform to PDF user space, then measure
// from the MediaBox's top-left corner. Works for any rotation, crop and
// UserUnit the viewport carries.
export function viewportBoxToMediaBox(box, viewportTransform, mediaBox) {
  const [a, b, c, d, e, f] = viewportTransform;
  const determinant = a * d - b * c;
  const toUser = (vx, vy) => ({
    x: (d * (vx - e) - c * (vy - f)) / determinant,
    y: (-b * (vx - e) + a * (vy - f)) / determinant,
  });
  const corners = [
    toUser(box.x, box.y),
    toUser(box.x + box.width, box.y),
    toUser(box.x, box.y + box.height),
    toUser(box.x + box.width, box.y + box.height),
  ];
  const xs = corners.map(point => point.x - mediaBox.x);
  const ys = corners.map(point => mediaBox.y + mediaBox.height - point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x: round(x), y: round(y), width: round(Math.max(...xs) - x), height: round(Math.max(...ys) - y) };
}

// The size and placement fill_flat_form should use for a box: about the size
// of the page's own label text, and never taller than the box allows.
export function suggestedPlacement(box, labelSize) {
  const size = Math.max(6, Math.min(11, labelSize, box.height * 0.75));
  if (box.kind === "checkbox") return { mark: "tick" };
  if (box.kind === "comb") return { font_size: round(Math.max(6, Math.min(12, box.height * 0.7))), comb: box.cells };
  return { font_size: round(size), valign: box.line ? "baseline" : "middle" };
}

// What detect_form_boxes says when the render check cannot be done here.
export function renderCheckNote(renderCheck) {
  if (renderCheck === "unavailable_encrypted") {
    return "\nThis file is encrypted, and render_pdf_page cannot render it in this host: only the native renderer "
      + "reads encrypted files (the macOS system renderer would need a decrypted copy on disk), and it is not "
      + "available here. Check the boxes against the page in a PDF viewer instead.";
  }
  if (renderCheck === "unavailable") {
    return "\nNo page renderer is available in this host (the native canvas is unavailable or blocked), so "
      + "render_pdf_page cannot do the render check here. Check the boxes against the page in a PDF viewer instead.";
  }
  return "";
}
