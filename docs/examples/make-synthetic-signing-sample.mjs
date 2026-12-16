// Builds docs/examples/synthetic-signing-sample.pdf, a one-page synthetic
// agreement for testing signature workflows (hosted /mcp/sign by pdf_url).
// Every name in it is a placeholder and the page says it is not a real
// agreement. Deterministic: run `node docs/examples/make-synthetic-signing-sample.mjs`
// and the bytes match the committed file (test/synthetic-signing-sample.test.js).
//
// The signature line, in the top-left PDF points that the signing tools use:
// page 1, x 200, y 266, width 260, height 26.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export const SAMPLE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "synthetic-signing-sample.pdf");

export async function buildSyntheticSigningSample() {
  const document = await PDFDocument.create();
  const fixed = new Date("2026-12-16T00:00:00Z");
  document.setTitle("Synthetic Sample Services Agreement");
  document.setAuthor("PDF Tools test fixture");
  document.setProducer("pdf-lib");
  document.setCreator("pdf-lib");
  document.setCreationDate(fixed);
  document.setModificationDate(fixed);
  const page = document.addPage([612, 792]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  let y = 720;
  const line = (text, face = font, size = 11, gap = 18) => {
    page.drawText(text, { x: 72, y, size, font: face });
    y -= gap;
  };
  line("SYNTHETIC TEST DOCUMENT - NOT A REAL AGREEMENT", bold, 10, 28);
  line("Sample Services Agreement", bold, 18, 30);
  line("This sample agreement is between Example Client LLC (\"Client\") and");
  line("Jane Example (\"Provider\"). It exists only to test electronic signature");
  line("workflows. No party, service, payment or obligation described here is real.", font, 11, 28);
  line("1. Services. Provider will deliver a sample report to Client.");
  line("2. Fees. Client will pay a sample fee of $0.00.");
  line("3. Term. This sample agreement ends on the day it is signed.", font, 11, 60);
  line("Provider signature:", bold, 11, 0);
  page.drawLine({ start: { x: 200, y: y - 2 }, end: { x: 460, y: y - 2 }, thickness: 0.8, color: rgb(0, 0, 0) });
  y -= 22;
  line("Name: Jane Example        Date: ____________", font, 10, 0);
  return document.save({ useObjectStreams: false });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(SAMPLE_PATH, await buildSyntheticSigningSample());
  console.log(`wrote ${SAMPLE_PATH}`);
}
