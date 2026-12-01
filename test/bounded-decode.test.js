// Decoded data is bounded (server/decode-budget.js, server/pdfjs-bounded.js): PDF.js's pinned worker is
// loaded with a guard in each decode growth path, pdf-lib's stream decoder is
// capped, and every PDF.js operation runs with its own budget. get_pdf_info
// reports document metadata it could not decode within the limit as a
// coverage gap.

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDeflate, deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  PDFDocument,
  PDFName,
  concatTransformationMatrix,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
} from "pdf-lib";
import { validateStructuredToolResult } from "../server/output-schemas.js";
import {
  DecodeBudgetExceeded,
  MAX_DECODED_CALL_BYTES,
  MAX_DECODED_STREAM_BYTES,
  decodeLimitReached,
  guardDecodeGrowth,
  unscopedDecodeLimitHits,
  withCallBudget,
} from "../server/decode-budget.js";
import { BoundedPdfjsUnavailable, boundedWorkerSource } from "../server/pdfjs-bounded.js";
import { hashBoundedPdfFileSafely } from "../server/bounded-pdf-file.js";
import { readContentFromDocument } from "../server/pdfjs-worker.js";
import { PDF_RESOURCE_LIMIT_CODE, createPdfjsSubprocessRequest, runPdfjsSubprocess } from "../server/pdfjs-subprocess.js";
import { createTestTempDirectory, removeTestTempDirectory } from "./helpers/temp-directory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OBSERVE = path.join(REPO_ROOT, "test/helpers/observe-document-in-process.mjs");
const require = createRequire(import.meta.url);
const MIB = 1024 * 1024;

function hasQpdf() {
  try {
    execFileSync("qpdf", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const QPDF = hasQpdf();

const XMP = title => `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${title}</rdf:li></rdf:Alt></dc:title>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;

/**
 * Flate data that decodes to totalBytes copies of one byte, built in 1 MiB
 * chunks so the test process never holds the decoded size.
 */
async function deflatedFill(totalBytes, byte) {
  const deflate = createDeflate({ level: 9 });
  const chunks = [];
  deflate.on("data", chunk => chunks.push(chunk));
  const ended = once(deflate, "end");
  const block = Buffer.alloc(MIB, byte);
  for (let written = 0; written < totalBytes; written += block.length) {
    const piece = totalBytes - written < block.length ? block.subarray(0, totalBytes - written) : block;
    if (!deflate.write(piece)) await once(deflate, "drain");
  }
  deflate.end();
  await ended;
  return Buffer.concat(chunks);
}

async function documentWithMetadata(stream, { title = "Info Title" } = {}) {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  doc.setTitle(title);
  doc.catalog.set(PDFName.of("Metadata"), doc.context.register(stream(doc.context)));
  return Buffer.from(await doc.save());
}

function observe(file) {
  const stdout = execFileSync(process.execPath, [OBSERVE, file], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * MIB,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 120_000,
  });
  return JSON.parse(stdout.slice(stdout.indexOf("{\"reason_codes\"")));
}

describe("bounded decode budget", () => {
  it("applies every PDF.js hook exactly once to the pinned worker, and refuses a source it does not match", () => {
    expect(require("pdfjs-dist/package.json").version).toBe("5.4.624");
    const source = readFileSync(require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"), "utf8");
    const patched = boundedWorkerSource(source);
    expect(patched.match(/globalThis\.__pdfToolsGuardDecodeGrowth\(/g)).toHaveLength(2);
    expect(patched.match(/globalThis\.__pdfToolsGuardImagePixels\(/g)).toHaveLength(3);
    expect(patched.match(/globalThis\.__pdfToolsGuardImageAllocation\(/g)).toHaveLength(2);
    expect(() => boundedWorkerSource(source.replace("  ensureBuffer(requested) {", "  ensureBuffer(n) {")))
      .toThrow(BoundedPdfjsUnavailable);
  });

  it("limits each stream and each call, and records that a limit was reached", async () => {
    await withCallBudget(async () => {
      expect(() => guardDecodeGrowth(MAX_DECODED_STREAM_BYTES + 1, 0)).toThrow(DecodeBudgetExceeded);
      expect(decodeLimitReached()).toBe(true);
    });
    await withCallBudget(async () => {
      for (let used = 0; used + 64 * MIB <= MAX_DECODED_CALL_BYTES; used += 64 * MIB) guardDecodeGrowth(64 * MIB, 0);
      expect(decodeLimitReached()).toBe(false);
      expect(() => guardDecodeGrowth(64 * MIB, 0)).toThrow(DecodeBudgetExceeded);
      expect(decodeLimitReached()).toBe(true);
    });
    await withCallBudget(async () => expect(decodeLimitReached()).toBe(false));
  });

  it("accepts only a positive finite image limit for a call", () => {
    for (const maxImagePixels of [Number.NaN, 0, -1, Infinity, "16"]) {
      expect(() => withCallBudget(() => {}, { maxImagePixels })).toThrow(TypeError);
    }
    expect(() => withCallBudget(() => {}, { maxImagePixels: 16 * MIB })).not.toThrow();
  });

  it("does not accumulate one budget across work outside a call", () => {
    // A long-running local server decodes far more than one call's budget
    // over its lifetime; only the per-stream limit applies outside a call.
    for (let index = 0; index < 16; index += 1) guardDecodeGrowth(64 * MIB, 0);
    const before = unscopedDecodeLimitHits();
    expect(() => guardDecodeGrowth(MAX_DECODED_STREAM_BYTES + 1, 0)).toThrow(DecodeBudgetExceeded);
    expect(decodeLimitReached()).toBe(false);
    // Counted, so a tool path missing its budget shows up in the tests.
    expect(unscopedDecodeLimitHits()).toBe(before + 1);
  });

  it("caps pdf-lib's stream decoder", async () => {
    // A small stream, decoded after most of the call's budget is spent, so
    // the cap is reached without allocating anything large.
    const doc = await PDFDocument.create();
    const stream = doc.context.stream(deflateSync(Buffer.alloc(8 * MIB, 0x20)), { Filter: "FlateDecode" });
    const { decodePDFRawStream } = await import("pdf-lib");
    await withCallBudget(async () => {
      // 378 MiB in steps under the per-stream limit, leaving 6 MiB.
      for (let step = 0; step < 6; step += 1) guardDecodeGrowth(63 * MIB, 0);
      expect(() => decodePDFRawStream(stream).decode()).toThrow(DecodeBudgetExceeded);
      expect(decodeLimitReached()).toBe(true);
    });
    await withCallBudget(async () => {
      expect(decodePDFRawStream(stream).decode().length).toBe(8 * MIB);
    });
  });
});

// read_pdf_content's page loop, driven with stand-in pages so each place a
// limit can surface is exercised deterministically.
describe("read_pdf_content pages that reach the decode limit", () => {
  const overLimit = () => guardDecodeGrowth(MAX_DECODED_STREAM_BYTES + 1, 0);
  const textOf = (...strings) => ({ items: strings.map(str => ({ str })) });
  const operatorList = { fnArray: [], argsArray: [] };
  const fakeDocument = pages => ({
    numPages: pages.length,
    async getPage(number) {
      return { getOperatorList: async () => operatorList, cleanup() {}, ...pages[number - 1] };
    },
  });
  const read = document => withCallBudget(() => readContentFromDocument(document, { max_pages: null }));

  it("fails the read when PDF.js swallows the limit and returns the page as empty", async () => {
    const document = fakeDocument([{
      async getTextContent() {
        try { overLimit(); } catch { /* PDF.js skips the stream */ }
        return textOf();
      },
    }]);
    await expect(read(document)).rejects.toBeInstanceOf(DecodeBudgetExceeded);
  });

  it("fails the read when PDF.js re-wraps the limit", async () => {
    const document = fakeDocument([
      { getTextContent: async () => textOf("First page") },
      {
        async getTextContent() {
          try { overLimit(); } catch { throw new Error("re-wrapped by PDF.js"); }
          return textOf();
        },
      },
    ]);
    await expect(read(document)).rejects.toBeInstanceOf(DecodeBudgetExceeded);
  });

  it("keeps an unrelated page failure as a page read error", async () => {
    const document = fakeDocument([{
      async getTextContent() { throw new Error("damaged page"); },
    }]);
    const result = await read(document);
    expect(result.page_read_error).toEqual({ page: 1, code: "PDFJS_PAGE_READ_FAILED" });
  });

  it("bounds the visibility measurement's decoding per call, not per page", async () => {
    // Each page's measurement decodes a 100 MiB image. Shared across the call,
    // the budget admits three; a fresh budget per page would admit all five
    // (and PDF.js's overlapping background decodes would hold them at once).
    let decoded = 0;
    const page = number => ({
      getTextContent: async () => textOf(`Page ${number}`),
      async getOperatorList() {
        try {
          guardDecodeGrowth(100 * MIB, 0);
          decoded += 1;
        } catch { /* PDF.js skips the image */ }
        return operatorList;
      },
    });
    const result = await read(fakeDocument([1, 2, 3, 4, 5].map(page)));
    expect(decoded).toBe(Math.floor(MAX_DECODED_CALL_BYTES / (100 * MIB)));
    expect(result.page_read_error).toBeNull();
    expect(result.pages_read).toBe(5);
    expect(result.output_text).toContain("Page 5");
  });

  it("does not charge a later page for a limit the visibility measurement reaches", async () => {
    // PDF.js finishes an image's decode in the background, after the operator
    // list resolves: here, while the next page's text is being read.
    const document = fakeDocument([
      {
        getTextContent: async () => textOf("First page"),
        async getOperatorList() {
          setTimeout(() => {
            try { overLimit(); } catch { /* PDF.js skips the image */ }
          }, 0);
          return operatorList;
        },
      },
      {
        async getTextContent() {
          await new Promise(resolve => setTimeout(resolve, 20));
          return textOf("Second page");
        },
      },
    ]);
    const result = await read(document);
    expect(result.page_read_error).toBeNull();
    expect(result.output_text).toContain("First page");
    expect(result.output_text).toContain("Second page");
  });
});

describe("get_pdf_info metadata decoding (observe_document, in process)", () => {
  let directory;
  let compressed;

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "bounded-decode");
    // Just over the per-stream limit: the decode stops at the limit either
    // way, and a larger stream only costs the test runner time to build.
    compressed = await deflatedFill(MAX_DECODED_STREAM_BYTES + MIB, 0x20);
  }, 60_000);

  afterAll(async () => {
    await removeTestTempDirectory(directory);
  });

  it("reports metadata it cannot decode within the limit as a gap, keeps Info, and stays bounded", async () => {
    const file = path.join(directory, "metadata-over-limit.pdf");
    await fs.writeFile(file, await documentWithMetadata(context => context.stream(compressed, {
      Type: "Metadata", Subtype: "XML", Filter: "FlateDecode",
    }), { title: "Kept Title" }));
    const result = observe(file);
    expect(result.reason_codes).toContain("METADATA_STREAM_UNBOUNDED");
    expect(result.info).toMatchObject({ Title: "Kept Title" });
    expect(result.xmp).toEqual({});
    // The limit was reached inside the operation's budget, not outside one.
    expect(result.unscoped_limit_hits).toBe(0);
    expect(result.max_rss_bytes).toBeLessThan(MAX_DECODED_STREAM_BYTES + 384 * MIB);
  }, 120_000);

  it.skipIf(!QPDF)("does the same for an encrypted file that opens without a password", async () => {
    const plain = path.join(directory, "metadata-over-limit-plain.pdf");
    const file = path.join(directory, "metadata-over-limit-encrypted.pdf");
    await fs.writeFile(plain, await documentWithMetadata(context => context.stream(compressed, {
      Type: "Metadata", Subtype: "XML", Filter: "FlateDecode",
    }), { title: "Kept Title" }));
    execFileSync("qpdf", ["--encrypt", "", "owner-secret", "256", "--", plain, file]);
    const result = observe(file);
    expect(result.reason_codes).toContain("METADATA_STREAM_UNBOUNDED");
    expect(result.info).toMatchObject({ Title: "Kept Title", EncryptFilterName: "Standard" });
    expect(result.max_rss_bytes).toBeLessThan(MAX_DECODED_STREAM_BYTES + 384 * MIB);
  }, 120_000);

  it("stops a PDF.js subprocess whose memory grows past the backstop limit", async () => {
    const file = path.join(REPO_ROOT, "example-fw9.pdf");
    const sourceFile = await hashBoundedPdfFileSafely(file, 250 * MIB, { assertPathAllowed: candidate => candidate });
    const request = () => createPdfjsSubprocessRequest({
      operation: "observe_document",
      source: {
        canonical_path: sourceFile.canonicalPath,
        file_identity: sourceFile.fileIdentity,
        sha256: sourceFile.sha256,
        size_bytes: sourceFile.sizeBytes,
      },
      password: null,
      allowedDirectories: [path.dirname(file)],
      options: { max_pages: 1, max_output_characters: 20_000 },
    });
    // With the ordinary limits the same read succeeds.
    await expect(runPdfjsSubprocess(request(), { isolationMode: "subprocess", timeoutMs: 60_000 }))
      .resolves.toMatchObject({ coverage: expect.any(Object) });
    await expect(runPdfjsSubprocess(request(), {
      isolationMode: "subprocess",
      timeoutMs: 60_000,
      memoryGrowthBytes: MIB,
    })).rejects.toMatchObject({ code: PDF_RESOURCE_LIMIT_CODE, reason: "worker_memory_limit" });
  }, 120_000);

  it("reads ordinary metadata exactly as before", async () => {
    const file = path.join(directory, "ordinary.pdf");
    await fs.writeFile(file, await documentWithMetadata(context => context.flateStream(
      new TextEncoder().encode(XMP("Annual Report")), { Type: "Metadata", Subtype: "XML" },
    ), { title: "Annual Report" }));
    const result = observe(file);
    expect(result.reason_codes).toEqual([]);
    expect(result.info).toMatchObject({ Title: "Annual Report", PDFFormatVersion: "1.7" });
    expect(result.xmp).toMatchObject({ "dc:title": "Annual Report" });
  }, 120_000);
});

/** One page drawing a gray image of the given pixel size, Flate-encoded. */
async function documentWithImage(width, height, { caption = true, colorSpace = "DeviceGray" } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const components = colorSpace === "DeviceRGB" ? 3 : 1;
  const data = await deflatedFill(width * height * components, 0xcc);
  const image = doc.context.register(doc.context.stream(data, {
    Type: "XObject",
    Subtype: "Image",
    Width: width,
    Height: height,
    ColorSpace: colorSpace,
    BitsPerComponent: 8,
    Filter: "FlateDecode",
  }));
  page.node.setXObject(PDFName.of("Im1"), image);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(512, 0, 0, 692, 50, 50),
    drawObject("Im1"),
    popGraphicsState(),
  );
  if (caption) page.drawText("Poster caption", { x: 50, y: 760, size: 12 });
  return Buffer.from(await doc.save());
}

describe("images over the image limit (stdio)", () => {
  let client;
  let transport;
  let directory;
  let posterPath;

  beforeAll(async () => {
    directory = await createTestTempDirectory(REPO_ROOT, "bounded-decode-images");
    posterPath = path.join(directory, "poster.pdf");
    // 8193 x 8193 is just over the 64M-pixel image limit.
    await fs.writeFile(posterPath, await documentWithImage(8193, 8193));
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, "server/index.js")],
      cwd: REPO_ROOT,
      env: { ...process.env, ALLOWED_DIRECTORIES: directory, DEFAULT_PROFILES_DIR: path.join(directory, "state") },
      stderr: "pipe",
    });
    client = new Client({ name: "bounded-decode-images-test", version: "1.0.0" });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    try {
      await client?.close();
      await transport?.close();
    } finally {
      await removeTestTempDirectory(directory);
    }
  });

  it("renders the rest of the page and says the image was not drawn", async () => {
    const result = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: posterPath, page: 1 } });
    expect(result.isError, JSON.stringify(result.content?.[0])).toBeFalsy();
    expect(validateStructuredToolResult("render_pdf_page", result).isError).toBeFalsy();
    expect(result.structuredContent.images_skipped_at_limit).toBe(1);
    expect(result.content[0].text).toMatch(/Incomplete render: 1 image\(s\) on this page exceed the image size limit/);
  }, 120_000);

  it("renders a page whose scan is larger than the renderer can draw, and says so", async () => {
    // 4097 x 4097: within the decode limits, just over the 16-megapixel canvas
    // (a 600 dpi A4 scan is about twice that).
    const scan = path.join(directory, "scan-over-canvas.pdf");
    await fs.writeFile(scan, await documentWithImage(4097, 4097));
    const result = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: scan, page: 1 } });
    expect(result.isError, JSON.stringify(result.content?.[0])).toBeFalsy();
    expect(result.structuredContent.images_skipped_at_limit).toBe(1);
    expect(result.content[0].text).toMatch(/at most 16 megapixels/);
  }, 120_000);

  it("says so when read_pdf_content's page image of a textless scan leaves the scan out", async () => {
    // A textless page falls back to a page-1 image. A scan over the canvas
    // limit is not drawn, so that image is blank, and the reply must say why.
    const scan = path.join(directory, "textless-scan.pdf");
    await fs.writeFile(scan, await documentWithImage(4097, 4097, { caption: false }));
    const result = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: scan } });
    expect(result.isError, JSON.stringify(result.content?.[0])).toBeFalsy();
    expect(result.structuredContent.extraction_mode).toBe("image-fallback");
    expect(result.content[1].type).toBe("image");
    expect(result.content[0].text).toMatch(/Incomplete render: 1 image\(s\) on this page exceed the image size limit/);
  }, 120_000);

  it("adds no notice to read_pdf_content's page image when everything was drawn", async () => {
    const small = path.join(directory, "textless-small.pdf");
    await fs.writeFile(small, await documentWithImage(400, 400, { caption: false }));
    const result = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: small } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.extraction_mode).toBe("image-fallback");
    expect(result.content[0].text).not.toMatch(/Incomplete render/);
  }, 120_000);

  it("leaves an ordinary render's result without the field", async () => {
    const ordinary = path.join(directory, "ordinary.pdf");
    await fs.writeFile(ordinary, await documentWithImage(400, 400));
    const result = await client.callTool({ name: "render_pdf_page", arguments: { pdf_path: ordinary, page: 1 } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty("images_skipped_at_limit");
    expect(result.content[0].text).not.toMatch(/Incomplete render/);
  }, 120_000);

  it("refuses page text past the decode limit with a typed, explained error", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    // Spaces only: an empty content stream, decoded in full to read its text.
    page.node.set(PDFName.of("Contents"), doc.context.register(
      doc.context.stream(await deflatedFill(MAX_DECODED_STREAM_BYTES + MIB, 0x20), { Filter: "FlateDecode" }),
    ));
    const file = path.join(directory, "large-content.pdf");
    await fs.writeFile(file, await doc.save());
    const result = await client.callTool({
      name: "read_pdf_pages",
      arguments: { pdf_path: file, start_page: 1, end_page: 1 },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe("PDF_RESOURCE_LIMIT_EXCEEDED");
    expect(result.content[0].text).toMatch(/decodes to more than PDF Tools processes \(128 MiB per stream/);
  }, 120_000);

  // read_pdf_content used to catch the page's failure, record it as an ordinary
  // page read error and answer "No text was found", followed by a blank page
  // image: the one reply a page that was never read must not give.
  it("refuses read_pdf_content past the decode limit instead of reporting no text", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of("Contents"), doc.context.register(
      doc.context.stream(await deflatedFill(MAX_DECODED_STREAM_BYTES + MIB, 0x20), { Filter: "FlateDecode" }),
    ));
    const file = path.join(directory, "large-content-read.pdf");
    await fs.writeFile(file, await doc.save());
    const result = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: file } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe("PDF_RESOURCE_LIMIT_EXCEEDED");
    expect(result.content[0].text).toMatch(/decodes to more than PDF Tools processes \(128 MiB per stream/);
    expect(result.content[0].text).not.toMatch(/No text was found/);
    expect(result.content.some(item => item.type === "image")).toBe(false);
  }, 120_000);

  it("refuses read_pdf_content when a later page reaches the decode limit", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).drawText("First page text", { x: 50, y: 700, size: 12 });
    const second = doc.addPage([612, 792]);
    second.node.set(PDFName.of("Contents"), doc.context.register(
      doc.context.stream(await deflatedFill(MAX_DECODED_STREAM_BYTES + MIB, 0x20), { Filter: "FlateDecode" }),
    ));
    const file = path.join(directory, "large-content-second-page.pdf");
    await fs.writeFile(file, await doc.save());
    const result = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: file } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe("PDF_RESOURCE_LIMIT_EXCEEDED");
    // Within its limits the same document reads normally.
    const firstOnly = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: file, max_pages: 1 } });
    expect(firstOnly.isError).toBeFalsy();
    expect(firstOnly.content[0].text).toMatch(/First page text/);
  }, 120_000);

  // The text-visibility measurement decodes images, and an RGB image can be
  // under the pixel limit yet over the per-stream limit (50 MP x 3 bytes =
  // 150 MB). PDF.js skips that image, finishing the decode in the background
  // after the operator list resolves, so the limit is reached while the next
  // page's text is being read. It belongs to the measurement and must not fail
  // a document whose text was all read.
  it("reads every page when an image reaches the stream limit only in the visibility measurement", async () => {
    const doc = await PDFDocument.load(await documentWithImage(8000, 6250, { colorSpace: "DeviceRGB" }));
    for (const label of ["Second", "Third", "Fourth"]) {
      doc.addPage([612, 792]).drawText(`${label} page text`, { x: 50, y: 700, size: 12 });
    }
    const file = path.join(directory, "text-over-large-rgb-image.pdf");
    await fs.writeFile(file, await doc.save());
    const result = await client.callTool({ name: "read_pdf_content", arguments: { pdf_path: file } });
    expect(result.isError, JSON.stringify(result.content?.[0])).toBeFalsy();
    for (const text of ["Poster caption", "Second page text", "Third page text", "Fourth page text"]) {
      expect(result.content[0].text).toContain(text);
    }
  }, 180_000);

  it("marks a visual comparison partial when an image was not drawn", async () => {
    const copy = path.join(directory, "poster-copy.pdf");
    await fs.copyFile(posterPath, copy);
    const result = await client.callTool({
      name: "compare_pdfs",
      arguments: { before_pdf_path: posterPath, after_pdf_path: copy, include_visual: true },
    });
    expect(result.isError, JSON.stringify(result.content?.[0])).toBeFalsy();
    expect(result.structuredContent.coverage.visual).toMatchObject({ status: "partial" });
    expect(result.structuredContent.coverage.visual.reason_codes).toContain("VISUAL_IMAGES_SKIPPED_AT_LIMIT");
  }, 180_000);
});

