// Scores detected answer boxes against hand-annotated ones. A detected box
// matches a truth box only when it is the same kind (a comb with the same
// number of cells), on the same page, and either they overlap at IoU >= 0.5,
// or both are answer lines whose spans overlap >= 70% of their union with
// bottom edges within 4 pt, or both are checkboxes whose centres are within
// half the truth box's side (at least 2 pt), which is where a tick lands.
// Pairs are taken greedily, best score first, each box at most once. Boxes
// found on a page that has nothing to fill all count against precision.

function intersectionOverUnion(left, right) {
  const width = Math.max(0, Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x));
  const height = Math.max(0, Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y));
  const shared = width * height;
  return shared / (left.width * left.height + right.width * right.height - shared);
}

function lineScore(left, right) {
  if (!(left.line && right.line)) return 0;
  const overlap = Math.max(0, Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x));
  const union = Math.max(left.x + left.width, right.x + right.width) - Math.min(left.x, right.x);
  return overlap / union >= 0.7 && Math.abs(left.y + left.height - (right.y + right.height)) <= 4
    ? 0.5 + overlap / union / 10
    : 0;
}

function checkboxScore(truth, found) {
  if (truth.kind !== "checkbox" || found.kind !== "checkbox") return 0;
  const distance = Math.hypot(
    truth.x + truth.width / 2 - found.x - found.width / 2,
    truth.y + truth.height / 2 - found.y - found.height / 2,
  );
  return distance <= Math.max(2, truth.width / 2) ? 0.6 : 0;
}

export function matchBoxes(truth, found) {
  const pairs = [];
  truth.forEach((expected, truthIndex) => found.forEach((detected, foundIndex) => {
    if (expected.page !== detected.page || expected.kind !== detected.kind) return;
    if (expected.kind === "comb" && expected.cells !== detected.cells) return;
    const overlap = intersectionOverUnion(expected, detected);
    const score = Math.max(overlap >= 0.5 ? overlap : 0, lineScore(expected, detected), checkboxScore(expected, detected));
    if (score > 0) pairs.push([score, truthIndex, foundIndex]);
  }));
  pairs.sort((left, right) => right[0] - left[0]);
  const usedTruth = new Set();
  const usedFound = new Set();
  const matches = [];
  for (const [, truthIndex, foundIndex] of pairs) {
    if (usedTruth.has(truthIndex) || usedFound.has(foundIndex)) continue;
    usedTruth.add(truthIndex);
    usedFound.add(foundIndex);
    matches.push([truth[truthIndex], found[foundIndex]]);
  }
  return {
    matches,
    missed: truth.filter((_, index) => !usedTruth.has(index)),
    extra: found.filter((_, index) => !usedFound.has(index)),
  };
}

export function precisionRecall(results) {
  const matched = results.reduce((sum, result) => sum + result.matches.length, 0);
  const found = results.reduce((sum, result) => sum + result.matches.length + result.extra.length, 0);
  const truth = results.reduce((sum, result) => sum + result.matches.length + result.missed.length, 0);
  return {
    matched,
    found,
    truth,
    precision: found === 0 ? 0 : matched / found,
    recall: truth === 0 ? 0 : matched / truth,
  };
}

// How well a detected box's label names its answer: the share of the
// hand-written label's content words (lower case, three or more letters or
// any number, without a few filler words) that the detected label also
// carries. 1 when every word is there, 0 when none is. A label carries the
// words a person reads to decide what to write, so this is what Claude has to
// go on when it matches answers to boxes.
const FILLER = new Set(["the", "and", "for", "from", "with", "this", "that", "your", "you", "are", "line", "lines", "row", "part", "page", "see", "column", "enter", "here"]);
function contentWords(label) {
  return new Set(String(label ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/).filter(word => (word.length >= 3 || /^\d+$/.test(word)) && !FILLER.has(word)));
}

export function labelScore(truthLabel, foundLabel) {
  const truth = contentWords(truthLabel);
  if (truth.size === 0) return null;
  const found = contentWords(foundLabel);
  let shared = 0;
  for (const word of truth) if (found.has(word)) shared += 1;
  return shared / truth.size;
}

// How much of a detected box's label belongs to its answer: the share of the
// detected label's content words that the hand-written label also carries. 1
// when every word is the true label's, 0 when none is. Recall alone rewards a
// label for carrying extra words, even another question's; this is the
// other side. A label with no content words says nothing wrong and is not
// scored.
export function labelPrecisionScore(truthLabel, foundLabel) {
  const found = contentWords(foundLabel);
  if (found.size === 0 || contentWords(truthLabel).size === 0) return null;
  const truth = contentWords(truthLabel);
  let shared = 0;
  for (const word of found) if (truth.has(word)) shared += 1;
  return shared / found.size;
}

const mean = scores => (scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : 0);

// The mean label score over every matched pair whose truth label has words,
// and beside it the mean label precision over every matched pair whose
// detected label has words too.
export function labelAgreement(results) {
  const pairs = results.flatMap(result => result.matches);
  const scores = pairs.map(([truth, found]) => labelScore(truth.label, found.label)).filter(score => score !== null);
  const precisions = pairs.map(([truth, found]) => labelPrecisionScore(truth.label, found.label)).filter(score => score !== null);
  return { scored: scores.length, mean: mean(scores), precision: { scored: precisions.length, mean: mean(precisions) } };
}
