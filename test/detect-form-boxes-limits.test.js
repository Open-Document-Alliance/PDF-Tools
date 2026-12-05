// The per-call limits of detect_form_boxes (FORM_BOX_CALL_LIMITS): a call
// stops before a further page at the time or box limit, reports where it
// stopped, and reads on from first_page. Run in its own file because it
// loads the bounded PDF.js worker in this process.
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

const W = 612;
const H = 792;
describe("the call limits on detect_form_boxes", () => {
  // Three pages, each with one labelled box.
  async function threePages() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let index = 0; index < 3; index += 1) {
      const page = doc.addPage([W, H]);
      page.drawText(`Full name ${index + 1}`, { x: 120, y: H - 140, size: 8, font });
      page.drawRectangle({ x: 120, y: H - 174, width: 220, height: 24, borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
    }
    return await doc.save();
  }
  const read = async (bytes, firstPage, limits) => {
    const { formBoxes } = await import("../server/pdfjs-worker.js");
    return await formBoxes(bytes, null, { first_page: firstPage, max_pages: 10, renderer_policy: "forced_unavailable" }, limits);
  };

  it("stops before a further page at the box limit, says so, and reads on from first_page", async () => {
    const bytes = await threePages();
    const stopped = await read(bytes, 1, { milliseconds: 1e9, boxes: 1 });
    expect(stopped).toMatchObject({ first_page: 1, last_page_read: 1, pages_read: 1, stopped: "box_limit" });
    expect(new Set(stopped.boxes.map(box => box.page))).toEqual(new Set([1]));
    const { stoppedNote } = await import("../server/form-boxes.js");
    expect(stoppedNote(stopped, { boxes: 1 })).toContain("Stopped after page 1: this call found 1 boxes");
    expect(stoppedNote(stopped)).toContain("Call again with first_page 2 to read on.");
    const rest = await read(bytes, 2, { milliseconds: 1e9, boxes: 1e9 });
    expect(rest).toMatchObject({ first_page: 2, last_page_read: 3, pages_read: 2, stopped: "none" });
  }, 60_000);

  it("always reads the first page, then stops at the time limit", async () => {
    const stopped = await read(await threePages(), 1, { milliseconds: 0, boxes: 1e9 });
    expect(stopped).toMatchObject({ last_page_read: 1, pages_read: 1, stopped: "time_limit" });
    expect(stopped.boxes.length).toBeGreaterThan(0);
  }, 60_000);

  it("reports none, and says nothing, when every wanted page was read", async () => {
    const result = await read(await threePages(), 1, undefined);
    expect(result).toMatchObject({ last_page_read: 3, pages_read: 3, stopped: "none" });
    const { stoppedNote } = await import("../server/form-boxes.js");
    expect(stoppedNote(result)).toBe("");
  }, 60_000);

  it("uses limits of 20 seconds and 50,000 boxes by default", async () => {
    const { FORM_BOX_CALL_LIMITS } = await import("../server/form-boxes.js");
    expect(FORM_BOX_CALL_LIMITS).toEqual({ milliseconds: 20_000, boxes: 50_000 });
  });
});
