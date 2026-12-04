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
