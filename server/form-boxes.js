// Finds the places to write, tick or sign on a flat form (one without
// fillable fields), from what the page itself prints: ruled boxes and cells,
// answer lines, rows of comb cells, checkbox squares and glyphs, underscore
// runs, and the labels around them. Pure: it takes each page's text items and
// vector evidence (layout-extraction's deriveOperatorEvidence) in the PDF.js
// viewport space, and returns boxes in the canonical top-left, MediaBox-relative
// space that fill_flat_form and apply_text take. It does not read the PDF.
//
// Shared by the local PDF.js worker and the hosted service.

// How much printed evidence one page may give detect_form_boxes: more than
// layout extraction keeps, because dense forms (a grid of comb cells, a long
// table) print more boxes than that, and a box cut off by the cap is a box
// the detector never sees. Measured to keep a page within budget (see
// test/form-boxes-scale.test.js).
export const FORM_BOX_EVIDENCE_LIMITS = Object.freeze({ rectLimit: 4096, segmentLimit: 8192 });
// One detect_form_boxes call stops before a further page once it has spent
// this long or found this many boxes; a page is never cut.
export const FORM_BOX_CALL_LIMITS = Object.freeze({ milliseconds: 20_000, boxes: 50_000 });
const TOLERANCE = 1.5;
const MIN_LINE = 24;
const MIN_SHORT_LINE = 9;
const CHECKBOX_MIN = 4;
const CHECKBOX_MAX = 22;
const COMB_CELL_MAX = 26;
const ANSWER_LINE_HEIGHT = 12;
const LABEL_LEFT_REACH = 180;
const OFFICIAL_USE = /\b(official use|office use|for (?:irs|hmrc|agency|office|official|department|staff)\b[^.]{0,20}\buse|staff only|do not write|leave blank)\b/i;
// A date: a date word, a format hint ("mm/dd/yyyy", "mo., day, yr."), "day
// of", or a label that is only a part of a date ("Day", "(month)"). "Day",
// "month" or "year" alone are not enough: "Amortization for this year" is
// an amount.
const DATE_LABEL = /\b(?:date|dated|dob|d\.o\.b|dd\s*[/.-]?\s*mm|mm\s*[/.-]?\s*dd|yyyy|fecha|dyddiad|datum)\b|\bmo\.?,?\s*day,?\s*(?:and\s*)?yr\b|\bday\s+of\b|^\W*(?:day|month|year)\W*$|\((?:day|month|year)\)/i;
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
// Blanks printed as text (underscores, rows of dots): matching them and
// splitting a run of text at them must use the same pattern, or the words
// between blanks shift.
const BLANK_RUN = /_{3,}|[.\u2024\u00b7]{6,}|\u2026{2,}/gu;
const CHECKBOX_GLYPHS = /[☐□❏❑▢⬜❒]/u;

const round = value => Math.round(value * 10) / 10;

// Index of the first item in `sorted` (ascending by `key`) whose key is at
// least `value`.
function lowerBound(sorted, value, key = item => item.pos) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (key(sorted[middle]) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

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
  // Merged rules keep the ascending order of their positions, so only those
  // within the tolerance below this one can take it.
  const merged = [];
  for (const segment of sorted) {
    let joined = null;
    for (let index = lowerBound(merged, segment.pos - TOLERANCE * 0.7); index < merged.length; index += 1) {
      const candidate = merged[index];
      if (Math.abs(candidate.pos - segment.pos) <= TOLERANCE * 0.7
        && segment.from <= candidate.to + TOLERANCE && segment.to >= candidate.from - TOLERANCE) {
        joined = candidate;
        break;
      }
    }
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
  // Sorted by position (a stable sort, so equal positions keep their order),
  // and searched by position rather than scanned whole.
  const verticalByPos = [...vertical].sort((left, right) => left.pos - right.pos);
  const horizontalByPos = [...horizontal].sort((left, right) => left.pos - right.pos);
  for (const top of horizontal) {
    const hanging = [];
    for (let index = lowerBound(verticalByPos, top.from - TOLERANCE); index < verticalByPos.length; index += 1) {
      const rule = verticalByPos[index];
      if (rule.pos > top.to + TOLERANCE) break;
      if (rule.from <= top.pos + TOLERANCE && rule.to > top.pos + 2) hanging.push(rule);
    }
    for (let index = 0; index + 1 < hanging.length; index += 1) {
      const left = hanging[index];
      const right = hanging[index + 1];
      if (right.pos - left.pos < 2) continue;
      const reach = Math.min(left.to, right.to);
      let bottom = null;
      for (let index = lowerBound(horizontalByPos, top.pos + 2, rule => rule.pos - 1e-9); index < horizontalByPos.length; index += 1) {
        const rule = horizontalByPos[index];
        if (rule.pos > reach + TOLERANCE) break;
        if (rule.pos > top.pos + 2 && rule.from <= left.pos + TOLERANCE && rule.to >= right.pos - TOLERANCE) {
          bottom = rule;
          break;
        }
      }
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
  const verticalByPos = [...vertical].sort((left, right) => left.pos - right.pos);
  const horizontalByPos = [...horizontal].sort((left, right) => left.pos - right.pos);
  for (const top of horizontal) {
    let bottom = null;
    for (let index = lowerBound(horizontalByPos, top.pos + 7, rule => rule.pos - 1e-9); index < horizontalByPos.length; index += 1) {
      const rule = horizontalByPos[index];
      if (rule.pos - top.pos > 80) break;
      if (rule.pos > top.pos + 7 && Math.min(rule.to, top.to) - Math.max(rule.from, top.from) >= 0.5 * (top.to - top.from)) {
        bottom = rule;
        break;
      }
    }
    if (!bottom) continue;
    const from = Math.max(top.from, bottom.from);
    const to = Math.min(top.to, bottom.to);
    if (to - from < 20) continue;
    const height = bottom.pos - top.pos;
    const splits = [];
    for (let index = lowerBound(verticalByPos, from + 2, rule => rule.pos - 1e-9); index < verticalByPos.length; index += 1) {
      const rule = verticalByPos[index];
      if (rule.pos >= to - 2) break;
      if (rule.pos > from + 2 && Math.min(rule.to, bottom.pos) - Math.max(rule.from, top.pos) >= height * 0.7) splits.push(rule.pos);
    }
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

// Boxes bucketed on a coarse grid, so "which boxes touch this one" costs the
// boxes nearby rather than every box on the page: a dense page has thousands.
function spatialIndex(boxes, tile = 24) {
  const buckets = new Map();
  const span = (from, size) => [Math.floor(from / tile), Math.floor((from + size) / tile)];
  for (const box of boxes) {
    const [x0, x1] = span(box.x, box.width);
    const [y0, y1] = span(box.y, box.height);
    for (let x = x0; x <= x1; x += 1) for (let y = y0; y <= y1; y += 1) {
      const key = `${x},${y}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(box);
    }
  }
  return box => {
    const found = new Set();
    const [x0, x1] = span(box.x, box.width);
    const [y0, y1] = span(box.y, box.height);
    for (let x = x0; x <= x1; x += 1) for (let y = y0; y <= y1; y += 1) {
      for (const other of buckets.get(`${x},${y}`) ?? []) found.add(other);
    }
    return [...found];
  };
}
const area = box => box.width * box.height;

function textInside(box, text) {
  return text.filter(item => intersectionArea(box, item) > 0.5 * area(item));
}

function cleanLabel(value) {
  return squash(value).slice(0, 120);
}

// Nearest text that names a box: inside its top-left, to its left on the same
// line, above it, or (for an answer line) just below it.
// Print that can name an answer has a letter or a digit; a comma, a leader
// dot or a symbol does not.
const WORDY = /[\p{L}\p{N}]/u;

function labelFor(box, text, { line = false, leftOnly = false } = {}) {
  const middle = box.y + box.height / 2;
  const onBand = item => item.y <= middle + 2 && item.y + item.height >= middle - 2 - (line ? box.height / 2 : 0);
  const left = text
    .filter(item => WORDY.test(item.text) && item.x + item.width <= box.x + 2 && box.x - (item.x + item.width) <= LABEL_LEFT_REACH
      && onBand(item))
    .sort((first, second) => (box.x - first.x - first.width) - (box.x - second.x - second.width))[0];
  if (left) {
    // The whole phrase: the words printed just before it on its line.
    const phrase = [left];
    let edge = left.x;
    const baseline = left.y + left.height;
    const before = text.filter(item => item !== left && item.x + item.width <= left.x + 1 && WORDY.test(item.text)
      && Math.abs(item.y + item.height - baseline) <= 3).sort((first, second) => second.x - first.x);
    for (const item of before) {
      // A line number reads with the question a leader runs from.
      const reach = phrase.length === 1 && LINE_NUMBER.test(phrase[0].text.trim()) ? 200 : 12;
      if (edge - (item.x + item.width) > reach || phrase.length >= 12) break;
      phrase.unshift(item);
      edge = item.x;
    }
    return cleanLabel(phrase.map(item => item.text).join(" "));
  }
  if (leftOnly) return "";
  const above = text
    .filter(item => WORDY.test(item.text) && item.y + item.height <= box.y + 2 && box.y - (item.y + item.height) <= 16
      && overlapX(item, box) > 0)
    .sort((first, second) => (box.y - first.y - first.height) - (box.y - second.y - second.height))[0];
  if (above) return cleanLabel(above.text);
  if (line) {
    const below = text
      .filter(item => WORDY.test(item.text) && item.y >= box.y + box.height - 1 && item.y - (box.y + box.height) <= 12 && overlapX(item, box) > 0)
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
    // A run of touching cells may hold narrower separators (a shaded cell
    // between day, month and year): each stretch of like-sized cells between
    // them is a comb of its own.
    const flush = () => {
      const like = (left, right) => Math.abs(left.width - right.width) <= Math.max(1.5, Math.max(left.width, right.width) * 0.2);
      const stretches = [];
      let stretch = [];
      for (const cell of run) {
        if (stretch.length > 0 && !like(stretch[0], cell)) {
          stretches.push(stretch);
          stretch = [];
        }
        stretch.push(cell);
      }
      stretches.push(stretch);
      // Two cells make a comb when they are the whole run, or one of several
      // groups split by separators (DD | MM | YYYY); a pair cut from a longer
      // run of other cells is two separate answers.
      const groups = stretches.filter(part => part.length >= 2);
      for (const part of groups) {
        if (part.length === 2 && stretches.length > 1 && groups.length < 2) continue;
        combs.push(part);
        for (const cell of part) grouped.add(cell);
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
export function detectPageAnswerBoxes({ text = [], segments = [], rects = [], rasterSegments = [], pageWidth = null, pageHeight = null }) {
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
    // A rule across the whole page is a border, unless verticals meet or
    // cross it (rows of cells drawn edge to edge).
    if (pageWidth !== null && rule.from <= pageWidth * 0.04 && rule.to >= pageWidth * 0.96) {
      const hanging = rules.vertical.filter(other => other.pos > rule.from && other.pos < rule.to
        && other.from <= rule.pos + 2 * TOLERANCE && other.to >= rule.pos - 2 * TOLERANCE).length;
      if (hanging < 3) return false;
    }
    return !headings.some(item => overlapX(item, { x: rule.from, width: rule.to - rule.from }) > 0
      && ((item.y >= rule.pos - 1 && item.y - rule.pos <= 10) || (rule.pos >= item.y + item.height - 1 && rule.pos - (item.y + item.height) <= 6)));
  });
  const closed = findCells(rules);
  // Open rows count only where no closed cell already covers them.
  const closedNear = spatialIndex(closed);
  const cells = [...closed, ...findBands(rules).filter(band => !closedNear(band).some(cell => intersectionArea(cell, band) > 0.5 * area(band)
    || intersectionArea(cell, band) > 0.5 * area(cell)))];
  const cellsNear = spatialIndex(cells);
  const boxes = [];

  // Cells: drop frames that enclose other cells, and cells full of print.
  const innermost = cells.filter(cell => !cellsNear(cell).some(other => other !== cell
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
  const { headerLabels, headerNames, rowLabels } = readTables(answerCells, rules, words);
  const smallEmpty = answerCells.filter(({ cell, label }) => label === null && cell.width <= COMB_CELL_MAX && cell.height <= 30);
  const { combs, grouped } = groupCombs(smallEmpty.map(({ cell }) => cell));
  for (const run of combs) {
    const box = { x: run[0].x, y: run[0].y, width: run.at(-1).x + run.at(-1).width - run[0].x, height: run[0].height };
    const label = labelFor(box, words);
    boxes.push({ kind: "comb", ...box, cells: run.length, label, source: "ruled_cells" });
  }
  for (const { cell, label, hint, header, headerRow, lineNumber, amount } of answerCells) {
    if (grouped.has(cell) || (header && !headerRow) || lineNumber) continue;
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
    // A table cell takes its column's header as its label, and is a date when
    // the header asks for one.
    const column = headerLabels.get(cell);
    // A narrow column headed Yes, No or "check" is ticked.
    if (label === null && column !== undefined && cell.width <= 60
      && (TICK_HEADER.test(column.split(" / ").at(-1)) || /\b(?:check|tick)\b/i.test(column))) {
      const tickRow = rowLabels.get(cell);
      boxes.push({ kind: "checkbox", ...cell, label: tickRow ? joinLabel(tickRow, " / ", column) : cleanLabel(column), source: "table_cell" });
      continue;
    }
    // A table cell is named by its column and its row; its kind comes from
    // the column alone, so a row's wording cannot make an amount a date.
    const row = rowLabels.get(cell);
    const heading = headerNames.get(cell) ?? column;
    const name = label ?? (column !== undefined ? (row ? joinLabel(heading, " / ", row) : cleanLabel(heading)) : labelFor(cell, words));
    const source = headerRow ? "table_cell" : label !== null ? "ruled_cell_with_label" : column !== undefined ? "table_cell" : "ruled_cell";
    const kind = kindFor(label ?? column ?? name, "text");
    // An amount is written to the right of its cell, as figures line up in a
    // column: a cell with its printed cents column, or one under a heading
    // that names money.
    const money = kind === "text" && label === null
      && (amount || (column !== undefined && AMOUNT_HEADING.test(heading) && !NOT_AMOUNT.test(heading)));
    boxes.push({ kind, ...cell, label: name, source, ...(money ? { amount: true } : {}) });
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
      // Right after a question, the number may sit inside the next box.
      const afterText = words.some(item => item.x + item.width <= rule.from + 3 && rule.from - (item.x + item.width) <= 12
        && item.y + item.height >= rule.pos - 10 && item.y <= rule.pos);
      const ending = words.find(item => item.x >= rule.to - 1 && item.x - rule.to <= (afterText ? 24 : 6)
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
    // "( ____ ) ____ - ____") continues the blank before it. Rows of dots
    // are blanks too.
    const blanks = [...item.text.matchAll(BLANK_RUN)];
    const between = item.text.split(BLANK_RUN);
    const trailing = between.length > 1 && cleanLabel(between[0]) === "" && cleanLabel(between.at(-1)) !== "";
    let previous = null;
    let blankIndex = -1;
    for (const match of blanks) {
      blankIndex += 1;
      const dotted = match[0][0] !== "_";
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
      // Dots that run up to a line number or a box lead the eye there; the
      // answer goes in the box.
      if (dotted) {
        const end = box.x + box.width;
        const leadsTo = words.some(other => other !== item && other.x >= end - 1 && other.x - end <= 24
          && Math.abs(other.y + other.height - baselineY) <= 4 && LINE_NUMBER.test(other.text.trim()))
          || rules.vertical.some(rule => Math.abs(rule.pos - end) <= 6 && rule.from <= baselineY - 4 && rule.to >= baselineY - 2);
        if (leadsTo) continue;
      }
      const source = dotted ? "dotted" : "underscores";
      const ownWords = trailing ? between[blankIndex + 1] : between[blankIndex];
      const wordless = ownWords.trim() !== "" && !/[\p{L}\p{N}]/u.test(ownWords);
      // An opening bracket or dash before a blank belongs to the blank.
      const own = cleanLabel(ownWords.replace(/[\s([{\-\u2013]+$/u, ""));
      const blank = wordless && previous
        ? { kind: previous.kind, ...box, label: previous.label, line: true, source }
        : (() => {
          const label = (wordless ? "" : own) || labelFor(box, words.filter(other => other !== item), { line: true });
          return { kind: kindFor(label, "text"), ...box, label, line: true, source };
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

  return nameBoxes(onPage(dropOfficialUse(dedupe(joinDotted(boxes, words)), words), pageWidth, pageHeight), words);
}

// Labels a person would read to know what goes in a box. The labels found
// with each box above are the nearest print; Claude matches answers to boxes
// by label, so a label that is only a line number or a format hint is
// completed from the print around it. An option keeps its option word: the
// question it answers is not added to it. Only labels change here: each
// box keeps the kind its own label gave it, and a comb named after the one
// before it keeps the confidence of a box its own print did not name.
const MARKER = /^\(?(?:\d{1,2}[a-z]?(?:\(\d\))?|[A-Z])\)?\.?$/;
const QUESTION_NUMBER = /^\d{1,2}(?:\.\d{1,2})*\.?$/;
const DATE_HINT = /^(?:dd|mm|yy|yyyy|d|m|y|day|month|year)(?:[\s/.-]+(?:dd|mm|yy|yyyy|d|m|y|day|month|year))*$/i;
// Instructions in brackets: a page reference, or four words or more ("(not
// included in Part III)", "(reste la línea 1 de la línea 2)").
const ASIDE = /\((?:see|attach)\b[^)]*\)|\((?:[^()\s]+\s+){3,}[^()]*\)|\([^()]*$/gi;
// A letter or number that is part of a name ("Schedule A", "Part I", "Box
// 1") or that the question refers to ("Add lines 28b and 28f"), rather than
// the line's own number.
const NAMES_MARKER = /(?:\b(?:lines?|and|or|to|through|from|schedules?|parts?|box|boxes|sections?|forms?|pages?|steps?|items?|parte|casillas?|l[ií]neas?|y|o)|,)$/iu;
const markerText = item => item.text.trim().replace(/\.$/, "");
// Each word's cleaned text, worked out once: the label pass compares many
// boxes with many words.
const cleanedText = new WeakMap();
const cleanText = item => {
  if (!cleanedText.has(item)) cleanedText.set(item, cleanLabel(item.text));
  return cleanedText.get(item);
};
const baselineOf = item => item.y + item.height;
const squash = value => value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/g, " ").replace(/[_.\s:]+$/u, "").replace(/^[\s:]+/, "").trim();
const tidy = value => squash(value.replace(ASIDE, " ").replace(/[.․·…]{3,}/gu, " "));
const contentWords = value => new Set(value.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/gu, "")
  .split(/[^a-z0-9]+/).filter(word => word.length >= 3 || /^\d+$/.test(word)));
// Whether a question carries every word a label already has.
const carries = (question, label) => {
  const have = contentWords(question);
  return [...contentWords(label)].every(word => have.has(word));
};
// Two parts of a label joined, the first shortened so the second survives
// the length limit: the option, the column or the row is what names the box.
function joinLabel(first, separator, second) {
  const room = 120 - separator.length - second.length;
  if (first.length <= room) return cleanLabel(`${first}${separator}${second}`);
  if (room < 15) return cleanLabel(second);
  return cleanLabel(`${first.slice(0, room - 3).replace(/\s+\S*$/u, "")}...${separator}${second}`);
}
const byReading = (first, second) => (baselineOf(first) - baselineOf(second) > 3 ? 1 : baselineOf(second) - baselineOf(first) > 3 ? -1 : first.x - second.x);

// The question a line number stands for. Tax forms print the number at both
// ends of a line: the question starts after the number in the left margin, on
// the box's line or a few lines above when it wraps, and runs to the number
// next to the box. Without a number in the margin, the question is the print
// that runs up to the number without a gap, and stops at another line's
// number: on a form with two columns of lines, the words further left belong
// to the other column's line.
function questionFor(marker, box, wordsNear) {
  const base = baselineOf(marker);
  const around = wordsNear({ x: 0, y: base - 50, width: box.x + 2, height: 56 });
  const start = around.filter(item => item !== marker && markerText(item) === markerText(marker) && item.x <= marker.x - 60
      && baselineOf(item) <= base + 3 && base - baselineOf(item) <= 40)
    .sort((first, second) => (base - baselineOf(first)) - (base - baselineOf(second)) || second.x - first.x)[0];
  let parts;
  let number = marker;
  if (start) {
    parts = around.filter(item => item !== start && item !== marker && WORDY.test(item.text) && item.x > start.x
      && item.x + item.width <= marker.x + 1 && baselineOf(item) >= baselineOf(start) - 3 && baselineOf(item) <= base + 3);
    number = start;
  } else {
    const line = around.filter(item => item !== marker && Math.abs(baselineOf(item) - base) <= 3);
    parts = [];
    if (box.x - (marker.x + marker.width) > 60) {
      // The number in the margin, with no number by the box: the words after it.
      let edge = marker.x + marker.width;
      for (const item of line.filter(other => other.x >= edge - 1 && other.x + other.width <= box.x + 2).sort((first, second) => first.x - second.x)) {
        if (item.x - edge > 24 || MARKER.test(item.text.trim())) break;
        parts.push(item);
        edge = item.x + item.width;
      }
    } else {
      let edge = marker.x;
      for (const item of line.filter(other => other.x + other.width <= edge + 1).sort((first, second) => second.x - first.x)) {
        if (edge - (item.x + item.width) > 24 || MARKER.test(item.text.trim())) break;
        parts.push(item);
        edge = item.x;
      }
    }
    parts = parts.filter(item => WORDY.test(item.text));
  }
  const text = tidy(parts.sort(byReading).map(item => item.text).join(" "));
  return text ? squash(`${number.text.trim()} ${text}`) : null;
}

// Lines that continue a caption: printed at its left edge, one under the
// other, within the box's height (a two-line label beside a box).
function captionLines(first, wordsNear, box) {
  const lines = [first];
  const column = wordsNear({ x: first.x - 2, y: box.y - 30, width: 4, height: box.height + 60 });
  for (const direction of [1, -1]) {
    let current = first;
    for (let guard = 0; guard < 3; guard += 1) {
      const next = column.find(item => !lines.includes(item) && WORDY.test(item.text) && Math.abs(item.x - first.x) <= 1.5
        && (direction > 0 ? item.y - baselineOf(current) : current.y - baselineOf(item)) >= -1
        && (direction > 0 ? item.y - baselineOf(current) : current.y - baselineOf(item)) <= 4
        && item.y + item.height / 2 >= box.y - 2 && item.y + item.height / 2 <= box.y + box.height + 2
        && continues(direction > 0 ? item.text : current.text));
      if (!next) break;
      lines.push(next);
      current = next;
    }
  }
  return lines.sort((left, right) => left.y - right.y);
}

// The whole line of a caption printed above a box, with its question number,
// and the line it wraps from: "1.4 Your full name" rather than the number
// alone.
function captionAbove(item, wordsNear, box) {
  const base = baselineOf(item);
  const line = [item];
  let right = item.x + item.width;
  // The rest of the line, as far as it runs over the box: print past its
  // right edge captions the next box, and a format hint is not a caption.
  for (const next of wordsNear({ x: item.x, y: base - 4, width: Math.max(0, box.x + box.width - item.x), height: 6 }).filter(other => other !== item && WORDY.test(other.text) && other.x >= right - 1
    && other.x < box.x + box.width && !DATE_HINT.test(cleanText(other)) && Math.abs(baselineOf(other) - base) <= 2).sort((first, second) => first.x - second.x)) {
    if (next.x - right > (line.length === 1 && QUESTION_NUMBER.test(item.text.trim()) ? 30 : 8)) break;
    line.push(next);
    right = next.x + next.width;
  }
  const start = QUESTION_NUMBER.test(item.text.trim()) && line.length > 1 ? line[1] : item;
  const wrapped = [];
  let current = start;
  // Only a line that starts in lower case runs on from the line above; a
  // capital, a number or a column letter starts a caption of its own.
  for (let guard = 0; guard < 2 && continues(line[0].text) && continues(current.text); guard += 1) {
    const previous = wordsNear({ x: start.x - 2, y: current.y - 30, width: 4, height: 31 }).find(other => !line.includes(other) && !wrapped.includes(other) && WORDY.test(other.text)
      && Math.abs(other.x - start.x) <= 1.5 && current.y - baselineOf(other) >= -1 && current.y - baselineOf(other) <= 4);
    if (!previous) break;
    wrapped.unshift(previous);
    current = previous;
  }
  return cleanLabel([...wrapped, ...line].map(other => other.text).join(" "));
}

const continues = text => /^\p{Ll}/u.test(text.trim());
const rowOf = (box, item) => baselineOf(item) >= box.y - 4 && item.y <= box.y + box.height + 4;
// Combs named after the comb before them rather than by their own print.
const borrowedLabel = new WeakSet();

function nameBoxes(boxes, words) {
  const wordsNear = spatialIndex(words);
  const named = boxes.map(box => ({ ...box, label: completeLabel(box, wordsNear) }));
  // A comb that printed no label of its own continues the one before it: the
  // next group of a split value on its row, or the next row of a grid. Both
  // have cells of the same size, and no print of their own between them.
  const combs = named.filter(box => box.kind === "comb").sort((left, right) => left.y - right.y || left.x - right.x);
  const cellWidth = box => box.width / (box.cells || 1);
  const printBetween = region => region.width > 0 && region.height > 0
    && wordsNear(region).some(item => WORDY.test(item.text) && overlapX(item, region) > 0.5 && overlapY(item, region) > 0.5);
  for (const box of combs) {
    if (box.label) continue;
    const before = combs.find(other => {
      if (other === box || contentWords(other.label).size === 0 || Math.abs(other.height - box.height) > 1.5 || Math.abs(cellWidth(other) - cellWidth(box)) > 1) return false;
      const gapX = box.x - (other.x + other.width);
      if (Math.abs(other.y - box.y) <= 1.5 && gapX >= -1 && gapX <= 24) {
        return !printBetween({ x: other.x + other.width, y: box.y, width: gapX, height: box.height });
      }
      const gapY = box.y - (other.y + other.height);
      if (Math.abs(other.x - box.x) <= 2 && Math.abs(other.width - box.width) <= 2 && gapY >= -1 && gapY <= 4) {
        return !printBetween({ x: box.x, y: other.y + other.height, width: box.width, height: gapY });
      }
      return false;
    });
    // A comb between two named ones, no nearer the one before than the one
    // after, could belong to either, and is left unnamed.
    if (before && !nearerOtherSide(box, before, combs)) {
      box.label = before.label;
      borrowedLabel.add(box);
    }
  }
  return named;
}

function nearerOtherSide(box, before, combs) {
  const sameRow = Math.abs(before.y - box.y) <= 1.5;
  const gap = sameRow ? box.x - (before.x + before.width) : box.y - (before.y + before.height);
  return combs.some(other => {
    if (other === box || other === before || borrowedLabel.has(other) || contentWords(other.label).size === 0 || other.label === before.label) return false;
    if (sameRow) return Math.abs(other.y - box.y) <= 1.5 && other.x >= box.x + box.width - 1 && other.x - (box.x + box.width) <= gap + 1;
    return Math.abs(other.x - box.x) <= 2 && other.y >= box.y + box.height - 1 && other.y - (box.y + box.height) <= gap + 1;
  });
}

function completeLabel(box, wordsNear) {
  const label = box.label ?? "";
  if (!label || box.kind === "checkbox") return label;
  // A further row of a line ("6, row 2") is completed as its first row is,
  // from the print beside that row, and keeps saying which row it is.
  const further = /^(.*), row (\d+)$/s.exec(label);
  if (further) {
    const index = Number(further[2]);
    const first = { ...box, y: box.y - (index - 1) * box.height, label: further[1] };
    return joinLabel(completeLabel(first, wordsNear), ", ", `row ${index}`);
  }
  const parts = label.split(" / ");
  const tail = parts.at(-1);
  const tokens = tail.split(/\s+/);
  const last = tokens.at(-1).replace(/\.$/, "");
  const own = tokens.slice(0, -1).join(" ");
  // A line number (or the leader text that ends at it): the question it
  // stands for, read from the number printed nearest the box. A label with
  // words of its own is replaced only by a question that carries them and
  // adds to them.
  if (MARKER.test(tokens.at(-1)) && !NAMES_MARKER.test(own)) {
    const row = wordsNear({ x: 0, y: box.y - 4, width: box.x + 2, height: box.height + 8 })
      .filter(item => rowOf(box, item) && item.x + item.width <= box.x + 2);
    const marker = row.filter(item => markerText(item) === last).sort((first, second) => second.x - first.x)[0];
    // Another line's number in the same column, printed nearer the box's
    // line, means the label took the wrong line's number: it is not built on.
    const bottom = box.y + box.height;
    const misread = marker && row.some(item => item !== marker && MARKER.test(item.text.trim()) && markerText(item) !== last
      && Math.abs(item.x - marker.x) <= 20 && Math.abs(baselineOf(item) - bottom) < Math.abs(baselineOf(marker) - bottom) - 1);
    const question = marker && !misread ? questionFor(marker, box, wordsNear) : null;
    if (question && question.split(/\s+/).length > 1 && carries(question, tidy(own)) && !carries(own, question)) {
      // The column stays in front, and a long question gives way to it.
      return cleanLabel([...parts.slice(0, -1), question].join(" / "));
    }
  }
  if (parts.length > 1) return label;
  // A format hint ("DD MM YYYY", "Day") is named by the caption before it. A
  // single letter is more often a line's letter than a hint.
  if (DATE_HINT.test(label) && label.length >= 2) {
    const hint = wordsNear({ x: box.x - 200, y: box.y - 30, width: box.width + 400, height: box.height + 34 })
      .find(item => cleanText(item) === label && (rowOf(box, item) || (item.y < box.y && box.y - baselineOf(item) <= 16)));
    if (hint) {
      const line = wordsNear({ x: 0, y: hint.y - 4, width: hint.x + 2, height: hint.height + 8 }).filter(item => item !== hint);
      const caption = labelFor(hint, line, { leftOnly: true });
      if (caption && !DATE_HINT.test(caption)) return cleanLabel(`${caption} (${label})`);
    }
    return label;
  }
  const near = item => item.y <= box.y + box.height + 4 && baselineOf(item) >= box.y - 20 && item.x <= box.x + box.width;
  const source = wordsNear({ x: box.x - LABEL_LEFT_REACH - 20, y: box.y - 20, width: box.width + LABEL_LEFT_REACH + 20, height: box.height + 24 })
    .filter(item => near(item) && WORDY.test(item.text) && label.endsWith(cleanText(item)));
  // A caption above the box: its whole line.
  const above = source.find(item => baselineOf(item) <= box.y + 2 && box.y - baselineOf(item) <= 16 && overlapX(item, box) > 0
    && cleanText(item) === label);
  if (above && contentWords(label).size > 0) {
    const caption = captionAbove(above, wordsNear, box);
    return caption.length > label.length ? caption : label;
  }
  // A caption beside the box that runs on to the next line.
  const beside = source.filter(item => rowOf(box, item) && item.x + item.width <= box.x + 2)
    .sort((first, second) => second.x - first.x)[0];
  if (beside) {
    const lines = captionLines(beside, wordsNear, box);
    if (lines.length > 1) return cleanLabel(lines.map(item => (item === beside ? label : item.text)).join(" "));
  }
  return label;
}

// A box is clipped to the page, and one mostly off it (drawn past the page
// edge) is dropped.
function onPage(boxes, pageWidth, pageHeight) {
  if (pageWidth === null || pageHeight === null) return boxes;
  const kept = [];
  for (const box of boxes) {
    const x = Math.max(0, box.x);
    const y = Math.max(0, box.y);
    const width = Math.min(pageWidth, box.x + box.width) - x;
    const height = Math.min(pageHeight, box.y + box.height) - y;
    if (width <= 0 || height <= 0 || width * height < 0.5 * area(box)) continue;
    kept.push(width === box.width && height === box.height ? box : { ...box, x, y, width, height });
  }
  return kept;
}

// PDF.js returns a long run of dots in pieces; pieces that touch on one
// baseline are one line. Its label is the text just before it on the line
// (or, failing that, what labelFor finds).
function joinDotted(boxes, words) {
  const dotted = boxes.filter(box => box.source === "dotted").sort((left, right) => left.y - right.y || left.x - right.x);
  const others = boxes.filter(box => box.source !== "dotted");
  const joined = [];
  for (const box of dotted) {
    const last = joined.at(-1);
    if (last && Math.abs(last.y - box.y) <= 1 && box.x - (last.x + last.width) <= 4) {
      last.width = box.x + box.width - last.x;
      last.label = last.label || box.label;
      continue;
    }
    joined.push({ ...box });
  }
  const isDots = item => /^[.\u2024\u00b7\u2026\s]*$/u.test(item.text);
  for (const box of joined) {
    const baseline = box.y + box.height;
    const onLine = words.filter(item => Math.abs(item.y + item.height - baseline) <= 4 && item.text.trim());
    // The phrase before the line, back to the previous dotted run or a gap.
    const before = [];
    let edge = box.x;
    for (const item of onLine.filter(item => item.x + item.width <= box.x + 2).sort((left, right) => right.x - left.x)) {
      if (isDots(item) || edge - (item.x + item.width) > 12) break;
      before.unshift(item.text);
      edge = item.x;
    }
    // A short phrase after it ("day of", "Signature of Declarant").
    const after = [];
    edge = box.x + box.width;
    for (const item of onLine.filter(item => item.x >= box.x + box.width - 2).sort((left, right) => left.x - right.x)) {
      if (isDots(item) || item.x - edge > 12 || after.length >= 4) break;
      after.push(item.text);
      edge = item.x + item.width;
    }
    // A caption printed under the line ("(month)").
    const caption = words
      .filter(item => item.y >= baseline - 1 && item.y - baseline <= 10 && overlapX(item, box) > Math.min(item.width, box.width) * 0.3)
      .sort((left, right) => left.y - right.y || left.x - right.x)[0];
    const label = cleanLabel([before.join(" "), after.join(" "), caption ? caption.text : ""]
      .map(text => text.replace(/[.\u2024\u00b7\u2026]{3,}/gu, " ").trim()).filter(Boolean).join(" ... "));
    box.label = label || box.label;
    box.kind = kindFor(box.label, "text");
  }
  return [...others, ...joined];
}

// Tables. A labelled cell with a column of empty cells under it (or a row of
// such headers under it) heads that column: it is not a place to write, and
// its label names the cells below. A row of empty cells whose top and bottom
// rules run on past its end, with nothing printed there, has one more cell on
// that side that no vertical rule closes (a table drawn without outer edges).
// A narrow cell holding only a line number is printed, not an answer. Marks
// entries `header` or `lineNumber`, adds the open-edge cells to `answerCells`,
// and returns each table cell's column label.
// A column of money: its heading names an amount, a cost or what is paid or
// earned. A heading that asks for a count, a share, a rate, a period or a
// description is not one, whatever else it says.
const AMOUNT_HEADING = /\b(?:amounts?|costs?|price|basis|totals?|income|expenses?|gain|loss|deductions?|depreciation|amortization|value|wages|salar(?:y|ies)|tax(?:es)?|payments?|paid|credits?|balance|fees?|rents?|interest|dividends?|proceeds|allowances?|dollars|pounds|euros|contributions?|contribuciones|payroll|n[oó]mina|importe|cantidad|swm)\b|[$£€]/i;
const NOT_AMOUNT = /\b(?:description|name|number|no\.|percent(?:age)?|rate|period|method|convention|date|year|years|month|life|kind|type|class(?:ification)?|address|code|identif\w*|ssn|ein|yes|no|miles|hours|days|weeks|units|quantity|shares|count|times|persons|employees)\b|%/i;
const TICK_HEADER = /^(?:\(?[a-z]\)\s*)?(?:yes|no|check\b.*|tick\b.*|x)$/i;
const LINE_NUMBER = /^\(?\d{1,2}[a-z]?(?:\(\d\))?\)?$/;
const COLUMN_LETTER = /^\([a-z]\)/i;
function readTables(answerCells, rules, words) {
  // Cells in one column share their right edge; a row marker printed at a
  // column's open left end can push one cell's left edge in.
  const sameColumn = (upper, lower) => Math.abs(upper.x + upper.width - (lower.x + lower.width)) <= 2
    && Math.abs(upper.x - lower.x) <= Math.min(16, Math.min(upper.width, lower.width) * 0.3);
  const touchesBelow = (upper, lower) => Math.abs(lower.y - (upper.y + upper.height)) <= 2;
  const under = (outer, inner) => inner.x >= outer.x - 2 && inner.x + inner.width <= outer.x + outer.width + 2;
  for (const entry of answerCells) {
    if (entry.label !== null || entry.cell.width > 30) continue;
    const inside = textInside(entry.frame, words).map(item => item.text.trim()).filter(Boolean);
    if (inside.length > 0 && inside.every(text => LINE_NUMBER.test(text))) entry.lineNumber = true;
  }
  const empty = () => answerCells.filter(entry => entry.label === null && !entry.hint && !entry.lineNumber && !entry.frame.open);
  // Each row of empty cells, by its top and bottom.
  const rowsOf = list => {
    const rows = new Map();
    for (const entry of list) {
      const key = `${Math.round(entry.cell.y)},${Math.round(entry.cell.y + entry.cell.height)}`;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(entry.cell);
    }
    return [...rows.values()].map(row => row.sort((left, right) => left.x - right.x));
  };
  // Open edges: rows of at least two empty cells side by side.
  const printed = box => words.filter(item => intersectionArea(item, box) > 0.5 * area(item));
  for (const row of rowsOf(empty())) {
    if (row.length < 2) continue;
    const top = row[0].y;
    const bottom = row[0].y + row[0].height;
    const along = pos => rules.horizontal.filter(rule => Math.abs(rule.pos - pos) <= TOLERANCE);
    for (const side of ["left", "right"]) {
      const edge = side === "left" ? row[0].x : row.at(-1).x + row.at(-1).width;
      const reach = list => side === "left"
        ? Math.min(...list.filter(rule => rule.from < edge - 1 && rule.to >= edge - TOLERANCE).map(rule => rule.from))
        : Math.max(...list.filter(rule => rule.to > edge + 1 && rule.from <= edge + TOLERANCE).map(rule => rule.to));
      const topReach = reach(along(top));
      const bottomReach = reach(along(bottom));
      if (!Number.isFinite(topReach) || !Number.isFinite(bottomReach)) continue;
      let from = side === "left" ? Math.max(topReach, bottomReach) : edge;
      let to = side === "left" ? edge : Math.min(topReach, bottomReach);
      // Stop at a vertical rule crossing the row on the way out.
      const crossing = rules.vertical.filter(rule => rule.pos > from + 1 && rule.pos < to - 1
        && Math.min(rule.to, bottom) - Math.max(rule.from, top) >= (bottom - top) * 0.7).map(rule => rule.pos);
      if (crossing.length > 0) {
        if (side === "left") from = Math.max(...crossing);
        else to = Math.min(...crossing);
      }
      if (to - from < 20) continue;
      const box = { x: from, y: top, width: to - from, height: bottom - top };
      const text = printed(box);
      // A row marker (a line number or letter) may sit at the outer end.
      const markers = text.filter(item => /^(?:\d{1,2}[a-z]?|[A-Za-z])$/.test(item.text.trim()));
      if (text.length !== markers.length) continue;
      if (markers.length > 0) {
        if (side === "left") box.x = Math.max(...markers.map(item => item.x + item.width)) + 2;
        else box.width = Math.min(...markers.map(item => item.x)) - 2 - box.x;
        box.width = side === "left" ? to - box.x : box.width;
      }
      if (box.width < 20) continue;
      if (answerCells.some(entry => intersectionArea(entry.frame, box) > 0.5 * area(box))) continue;
      answerCells.push({ cell: box, label: null, frame: { ...box }, openEdge: side, marked: markers.length > 0 });
    }
  }
  // A line's marker is printed on its first row only. Its other rows keep
  // the same column, so an open-edge cell without a marker stops where the
  // marked cell above or below it does, rather than running on into the
  // column of line numbers.
  const openCells = answerCells.filter(entry => entry.openEdge);
  // Index the open cells by their rounded top and bottom, so a cell finds
  // the cells touching it above and below without a scan of the page, and
  // spread the marked cells' start outwards through those neighbours once
  // each: linear in the rows whichever row of a line holds its marker.
  const byTop = new Map();
  const byBottom = new Map();
  const index = (map, pos, entry) => {
    const key = Math.round(pos);
    if (map.has(key)) map.get(key).push(entry);
    else map.set(key, [entry]);
  };
  for (const entry of openCells) {
    index(byTop, entry.cell.y, entry);
    index(byBottom, entry.cell.y + entry.cell.height, entry);
  }
  const touching = (map, pos) => {
    const found = [];
    for (let key = Math.round(pos) - 3; key <= Math.round(pos) + 3; key += 1) found.push(...(map.get(key) ?? []));
    return found;
  };
  const guides = openCells.filter(entry => entry.marked);
  for (let next = 0; next < guides.length; next += 1) {
    const guide = guides[next];
    const left = guide.openEdge === "left";
    const end = box => (left ? box.x + box.width : box.x);
    const start = box => (left ? box.x : box.x + box.width);
    const neighbours = [...touching(byTop, guide.cell.y + guide.cell.height), ...touching(byBottom, guide.cell.y)];
    for (const entry of neighbours) {
      if (entry.marked || entry.openEdge !== guide.openEdge) continue;
      if (Math.abs(end(guide.cell) - end(entry.cell)) > 2) continue;
      if (!touchesBelow(guide.cell, entry.cell) && !touchesBelow(entry.cell, guide.cell)) continue;
      if (left ? start(guide.cell) <= start(entry.cell) + 1 : start(guide.cell) >= start(entry.cell) - 1) continue;
      const cell = left
        ? { ...entry.cell, x: guide.cell.x, width: end(entry.cell) - guide.cell.x }
        : { ...entry.cell, width: guide.cell.x + guide.cell.width - entry.cell.x };
      if (cell.width < 20) continue;
      entry.cell = cell;
      entry.frame = { ...cell };
      entry.marked = true;
      guides.push(entry);
    }
  }
  // A narrow empty cell right after a wider one in the same row, with no
  // heading of its own above it, is the cents part of an amount: the two are
  // one answer. Only where it repeats down a column, as amount columns do.
  const centsPairs = [];
  for (const entry of empty()) {
    const cell = entry.cell;
    if (cell.width < 10 || cell.width > 24) continue;
    const dollars = answerCells.find(other => other !== entry && other.label === null && !other.lineNumber
      && Math.abs(other.cell.y - cell.y) <= 1 && Math.abs(other.cell.height - cell.height) <= 1
      && Math.abs(other.cell.x + other.cell.width - cell.x) <= 1.5 && other.cell.width >= cell.width * 1.8);
    if (!dollars) continue;
    centsPairs.push([dollars, entry]);
  }
  const centsColumns = new Map();
  for (const [, cents] of centsPairs) {
    const key = Math.round(cents.cell.x);
    centsColumns.set(key, (centsColumns.get(key) ?? 0) + 1);
  }
  for (const [dollars, cents] of centsPairs) {
    if ((centsColumns.get(Math.round(cents.cell.x)) ?? 0) < 2) continue;
    // A heading over the narrow column alone makes it a column of its own.
    const ownHeading = words.some(item => item.x >= cents.cell.x - 1 && item.x + item.width <= cents.cell.x + cents.cell.width + 1
      && item.y + item.height <= cents.cell.y && cents.cell.y - item.y <= 40 && !LINE_NUMBER.test(item.text.trim()));
    if (ownHeading || dollars.merged || cents.merged) continue;
    dollars.cell = { ...dollars.cell, width: cents.cell.x + cents.cell.width - dollars.cell.x };
    dollars.frame = { ...dollars.frame, width: dollars.cell.width };
    cents.merged = true;
    dollars.amount = true;
  }
  for (let index = answerCells.length - 1; index >= 0; index -= 1) {
    if (answerCells[index].merged) answerCells.splice(index, 1);
  }
  // Neighbours through a grid index, in the cells' own order, so a dense
  // table costs what is near each cell rather than every cell.
  const position = new Map(answerCells.map((entry, index) => [entry, index]));
  const byFrame = new Map(answerCells.map(entry => [entry.frame, entry]));
  const framesNear = spatialIndex(answerCells.map(entry => entry.frame));
  const near = box => framesNear({ x: box.x - 3, y: box.y - 3, width: box.width + 6, height: box.height + 6 })
    .map(frame => byFrame.get(frame))
    .filter(Boolean)
    .sort((first, second) => position.get(first) - position.get(second));
  const wordsNear = spatialIndex(words);
  // Headers, from the bottom up so a header over headers is found too.
  const headerLabels = new Map();
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of answerCells) {
      if (entry.label === null || entry.header) continue;
      const below = near(entry.frame).filter(other => other !== entry && touchesBelow(entry.frame, other.frame) && under(entry.frame, other.frame));
      const column = below.filter(other => other.header || (other.label === null && !other.lineNumber && !other.hint
        && near(other.frame).some(next => next !== other && next.label === null && sameColumn(other.frame, next.frame)
          && touchesBelow(other.frame, next.frame))));
      if (column.length === 0 || column.length < below.length * 0.5) continue;
      entry.header = true;
      changed = true;
      // A header drawn without a rule above the first row holds that row: the
      // room left under its label is as tall as the rows below it.
      // The row is marked like the rows below it, by a letter or number
      // printed level with it, left of the table.
      const rowHeight = median(column.map(other => other.frame.height));
      const room = entry.cell;
      const marked = wordsNear({ x: 0, y: room.y, width: room.x + 1, height: room.height }).some(item => item.x + item.width <= room.x + 1
        && item.y + item.height / 2 >= room.y && item.y + item.height / 2 <= room.y + room.height
        && /^(?:\d{1,2}[a-z]?|[A-Z])$/.test(item.text.trim()));
      if (room !== entry.frame && marked && room.height >= rowHeight * 0.8 && room.height <= rowHeight * 1.5) {
        entry.headerRow = true;
      }
    }
  }
  // Each empty cell's label: the headers stacked above its column, top first.
  // A heading printed over several lines names the cell in full
  // (headerNames); its line nearest the cells still decides the cell's kind.
  const headerNames = new Map();
  for (const entry of empty()) {
    const names = [];
    let current = entry.frame;
    let stacked = 1;
    for (let guard = 0; guard < 200; guard += 1) {
      // A header spans its column; a cell above in the same column may be
      // narrower than this one (a row marker at its open end).
      const above = near(current).find(other => other !== entry && touchesBelow(other.frame, current)
        && ((other.header && under(other.frame, current)) || (other.label === null && sameColumn(other.frame, current))));
      if (!above) break;
      if (above.header) names.unshift(above.label);
      else stacked += 1;
      current = above.frame;
    }
    // A column without a ruled header cell takes the words printed just
    // above its top cell, within its width.
    if (names.length === 0) {
      const below = near(entry.frame).some(other => other !== entry && other.label === null && sameColumn(other.frame, entry.frame)
        && touchesBelow(entry.frame, other.frame));
      const heading = wordsNear({ x: current.x - 2, y: current.y - 12, width: current.width + 4, height: 13 }).filter(item => item.y + item.height <= current.y + 1 && current.y - (item.y + item.height) <= 10
        && item.x >= current.x - 2 && item.x + item.width <= current.x + current.width + 2);
      if ((stacked >= 2 || below) && heading.length > 0) {
        names.push(heading.sort((first, second) => first.y - second.y || first.x - second.x).map(item => item.text).join(" "));
        // The heading's other lines, stacked over the one nearest the cells
        // within the column ("(e) Depreciation allowed or allowable since
        // acquisition"): the last line alone rarely names the column.
        // A heading starts at its column letter ("(e)"); a line number above
        // it belongs to the line before the table, so the climb stops there.
        const lines = [...heading];
        const opens = items => COLUMN_LETTER.test([...items].sort((first, second) => first.x - second.x)[0].text.trim());
        for (let guard = 0; guard < 5 && !opens(lines.filter(item => item.y === Math.min(...lines.map(other => other.y)))); guard += 1) {
          const top = Math.min(...lines.map(item => item.y));
          const next = wordsNear({ x: current.x - 2, y: top - 14, width: current.width + 4, height: 14 })
            .filter(item => !lines.includes(item) && baselineOf(item) <= top + 1 && top - baselineOf(item) <= 4
              && item.x >= current.x - 2 && item.x + item.width <= current.x + current.width + 2);
          if (next.length === 0 || next.some(item => LINE_NUMBER.test(item.text.trim()) || /^\d{1,2}[a-z]?\s/.test(item.text.trim()))) break;
          lines.push(...next);
        }
        if (lines.length > heading.length) {
          headerNames.set(entry.cell, cleanLabel(lines.sort((first, second) => (baselineOf(first) - baselineOf(second) > 2 ? 1
            : baselineOf(second) - baselineOf(first) > 2 ? -1 : first.x - second.x)).map(item => item.text).join(" ")));
        }
      }
    }
    if (names.length > 0) headerLabels.set(entry.cell, cleanLabel(names.join(" / ")));
  }
  // Each table cell's row: what is printed to the left of the row's first
  // cell (the line's question, or a row letter).
  const rowLabels = new Map();
  const rows = new Map();
  for (const entry of empty()) {
    if (!headerLabels.has(entry.cell)) continue;
    let first = entry.frame;
    for (let guard = 0; guard < 200; guard += 1) {
      const before = near(first).find(other => other.frame !== first && Math.abs(other.frame.y - first.y) <= 1.5
        && Math.abs(other.frame.height - first.height) <= 1.5 && Math.abs(other.frame.x + other.frame.width - first.x) <= 1.5);
      if (!before) break;
      first = before.frame;
    }
    if (!rows.has(first)) rows.set(first, { first, cells: [], label: labelFor(first, words, { leftOnly: true }) });
    rows.get(first).cells.push(entry.cell);
  }
  // A line printed over several rows names only its first: the rows under it
  // with nothing printed beside them are its further rows, and each says
  // which ("6, row 2").
  const lineOf = label => label.trim().split(/\s+/)[0];
  const sameLine = (label, first) => label === first || (LINE_NUMBER.test(lineOf(label)) && lineOf(label) === lineOf(first));
  const ordered = [...rows.values()].sort((upper, lower) => upper.first.y - lower.first.y);
  const runs = new Map();
  const printedBefore = first => wordsNear({ x: 0, y: first.y, width: first.x + 1, height: first.height })
    .some(item => item.text.trim() && item.x + item.width <= first.x + 1
      && item.y + item.height / 2 >= first.y && item.y + item.height / 2 <= first.y + first.height);
  for (const row of ordered) {
    if (!row.label && printedBefore(row.first)) continue;
    const above = ordered.find(other => other !== row && touchesBelow(other.first, row.first) && sameColumn(other.first, row.first)
      && other.cells.length === row.cells.length);
    const run = above && (runs.get(above) ?? (above.label ? [above] : null));
    // A row that repeats its line's number or words beside it is one more of
    // its rows, not a new line.
    if (!run || (row.label && !sameLine(row.label, run[0].label))) continue;
    run.push(row);
    runs.set(row, run);
    runs.set(run[0], run);
  }
  for (const row of ordered) {
    const run = runs.get(row);
    const label = run ? `${run[0].label}, row ${run.indexOf(row) + 1}` : row.label;
    if (label) for (const cell of row.cells) rowLabels.set(cell, label);
  }
  return { headerLabels, headerNames, rowLabels };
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
// that matched a hand-annotated box of the same kind on the eleven tuning
// forms, smoothed as (matched + 1) / (found + 2) and capped at 0.95. It ranks
// boxes; it is not a probability for a new form, and on held-out forms the
// same kinds have scored lower (recorded in test/fixtures/eval/flat-forms).
// Kinds never seen on the tuning forms (bracket checkboxes) get 0.5,
// meaning unmeasured.
const CONFIDENCE = {
  ruled_cells: [0.95, 0.88],
  ruled_square: [0.95, 0.5],
  checkbox_glyph: [0.95, 0.95],
  checkbox_brackets: [0.5, 0.5],
  table_cell: [0.91, 0.91],
  ruled_cell: [0.62, 0.58],
  ruled_cell_with_label: [0.59, 0.59],
  underscores: [0.59, 0.75],
  dotted: [0.84, 0.67],
  answer_line: [0.66, 0.33],
};

export function boxConfidence(box) {
  const [labelled, unlabelled] = CONFIDENCE[box.source] ?? [0.5, 0.5];
  return box.label && !borrowedLabel.has(box) ? labelled : unlabelled;
}

const PRIORITY = { dotted: 2, ruled_cells: 6, ruled_square: 5, ruled_cell_with_label: 5, table_cell: 5, ruled_cell: 4, checkbox_glyph: 4, checkbox_brackets: 4, answer_line: 3, underscores: 2 };

function dedupe(boxes) {
  const ordered = [...boxes].sort((left, right) => (PRIORITY[right.source] ?? 0) - (PRIORITY[left.source] ?? 0));
  const kept = [];
  const grid = new Map();
  const tile = 24;
  const tiles = box => {
    const keys = [];
    for (let x = Math.floor(box.x / tile); x <= Math.floor((box.x + box.width) / tile); x += 1) {
      for (let y = Math.floor(box.y / tile); y <= Math.floor((box.y + box.height) / tile); y += 1) keys.push(`${x},${y}`);
    }
    return keys;
  };
  for (const box of ordered) {
    const near = new Set(tiles(box).flatMap(key => grid.get(key) ?? []));
    const clash = [...near].some(other => {
      const shared = intersectionArea(box, other);
      return shared > 0.5 * Math.min(area(box), area(other));
    });
    if (clash) continue;
    kept.push(box);
    for (const key of tiles(box)) {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(box);
    }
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
  return onMediaBox({ x: round(x), y: round(y), width: round(Math.max(...xs) - x), height: round(Math.max(...ys) - y) }, mediaBox);
}

// Rounding to 0.1 pt can carry a box clipped to the page edge past it (a
// 595.276 pt page edge comes back as 595.3), and fill_flat_form refuses any
// box past the page. Keep both edges on the page, rounding inward.
const floorTenth = value => Math.floor(value * 10 + 1e-6) / 10;
function onMediaBox(placed, mediaBox) {
  const result = { ...placed };
  for (const [start, size, limit] of [["x", "width", mediaBox.width], ["y", "height", mediaBox.height]]) {
    if (result[start] <= 0) {
      result[size] = floorTenth(result[size] + result[start]);
      result[start] = 0;
    }
    if (result[start] + result[size] > limit) result[size] = floorTenth(limit - result[start]);
  }
  return result;
}

// The size and placement fill_flat_form should use for a box: about the size
// of the page's own label text, never taller than the box allows, and to the
// right for an amount.
export function suggestedPlacement(box, labelSize) {
  const size = Math.max(6, Math.min(11, labelSize, box.height * 0.75));
  if (box.kind === "checkbox") return { mark: "tick" };
  if (box.kind === "comb") return { font_size: round(Math.max(6, Math.min(12, box.height * 0.7))), comb: box.cells };
  return { font_size: round(size), valign: box.line ? "baseline" : "middle", ...(box.amount ? { align: "right" } : {}) };
}

// What detect_form_boxes says when a call stopped before its last page.
export function stoppedNote(result, limits = FORM_BOX_CALL_LIMITS) {
  if (result.stopped === "none") return "";
  const reason = result.stopped === "time_limit"
    ? "this call's time limit was reached"
    : `this call found ${limits.boxes.toLocaleString("en-US")} boxes`;
  return `\nStopped after page ${result.last_page_read}: ${reason}, so later pages were not read. `
    + `Call again with first_page ${result.last_page_read + 1} to read on.`;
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
