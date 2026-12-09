// The eval's matching rule: a detected box counts only when it is the kind of
// box the person would fill, in the right place, so the eval cannot flatter
// the detector.
import { describe, expect, it } from "vitest";
import { labelAgreement, labelPrecisionScore, labelScore, matchBoxes, precisionRecall } from "./flat-form-scoring.js";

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

  it("scores a label by the share of the hand-written label's words it carries", () => {
    expect(labelScore("(d) Sales price", "(d) Sales price (see page D-3)")).toBe(1);
    // Numbers count: "line 1 row 2" asks for row 2 of line 1.
    expect(labelScore("(d) Sales price / line 1 row 2", "(d) Sales price (see page D-3)")).toBe(0.5);
    expect(labelScore("Properties A / 5 Advertising", "A / 5 Advertising")).toBeCloseTo(2 / 3);
    expect(labelScore("6 taxable income", ",")).toBe(0);
    expect(labelScore("/ (a)", "anything")).toBeNull();
  });

  it("scores a label's precision by the share of its own words that belong to the true label", () => {
    // Another question's words cost a label nothing in recall; they cost it here.
    expect(labelScore("22 Supplies", "22 Supplies 11 Commissions and fees")).toBe(1);
    expect(labelPrecisionScore("22 Supplies", "22 Supplies 11 Commissions and fees")).toBeCloseTo(2 / 5);
    expect(labelPrecisionScore("22 Supplies", "22 Supplies")).toBe(1);
    expect(labelPrecisionScore("Supplies", "Commissions and fees")).toBe(0);
    // A label with no words says nothing wrong, so it is not scored.
    expect(labelPrecisionScore("Supplies", "")).toBeNull();
    expect(labelPrecisionScore("/ (a)", "Supplies")).toBeNull();
  });

  it("averages label scores over matched boxes only", () => {
    const result = matchBoxes([box("text", { label: "Full name" }), box("text", { page: 2, label: "Address" })], [box("text", { label: "Name" })]);
    expect(labelAgreement([result])).toEqual({ scored: 1, mean: 0.5, precision: { scored: 1, mean: 1 } });
  });
});
