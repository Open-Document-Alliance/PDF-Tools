// The eval's matching rule: a detected box counts only when it is the kind of
// box the person would fill, in the right place, so the eval cannot flatter
// the detector.
import { describe, expect, it } from "vitest";
import { matchBoxes, precisionRecall } from "./flat-form-scoring.js";

const box = (kind, extra = {}) => ({ page: 1, kind, x: 100, y: 100, width: 200, height: 20, ...extra });

describe("flat-form eval matching", () => {
  it("matches the same kind in the same place", () => {
    expect(matchBoxes([box("text")], [box("text")]).matches).toHaveLength(1);
  });

  it("does not count a box of another kind, or a comb with other cells", () => {
    expect(matchBoxes([box("comb", { cells: 8 })], [box("text", { line: true })]).matches).toHaveLength(0);
    expect(matchBoxes([box("comb", { cells: 8 })], [box("comb", { cells: 6 })]).matches).toHaveLength(0);
    expect(matchBoxes([box("checkbox", { width: 10, height: 10 })], [box("text", { width: 10, height: 10 })]).matches).toHaveLength(0);
  });

  it("pairs a thin strip with a tall box only by overlap, not by the answer-line rule", () => {
    const tall = box("text", { height: 75 });
    const strip = box("text", { y: 163, height: 12, line: true });
    expect(matchBoxes([tall], [strip]).matches).toHaveLength(0);
    expect(matchBoxes([box("text", { y: 163, height: 12, line: true })], [strip]).matches).toHaveLength(1);
  });

  it("counts boxes found on a page with nothing to fill against precision", () => {
    const result = precisionRecall([matchBoxes([], [box("text", { page: 3 })])]);
    expect(result).toMatchObject({ found: 1, matched: 0, precision: 0 });
  });
});
