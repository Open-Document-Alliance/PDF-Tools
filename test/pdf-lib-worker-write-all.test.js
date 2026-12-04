// The pdf-lib worker writes its reply to stdout as one JSON document. A pipe
// may take only part of a write; every byte must still reach the parent.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const WORKER_SOURCE = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "pdf-lib-worker.js"),
  "utf8",
);

const written = [];
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal();
  let call = 0;
  return {
    ...actual,
    writeSync: (fd, buffer, offset = 0, length = buffer.length - offset) => {
      call += 1;
      if (call % 3 === 2) throw Object.assign(new Error("pipe full"), { code: "EAGAIN" });
      const taken = Math.min(length, 7);
      written.push(Buffer.from(buffer.subarray(offset, offset + taken)));
      return taken;
    },
  };
});

describe("the pdf-lib worker's reply write", () => {
  it("keeps writing after a short write or a full pipe until every byte is out", async () => {
    const { writeAllSync } = await import("../server/pdf-lib-worker.js");
    const reply = Buffer.from(JSON.stringify({ placed: Array.from({ length: 40 }, (_, index) => ({ index, text: "Nguyễn Thị" })) }));
    writeAllSync(1, reply);
    expect(Buffer.concat(written).equals(reply)).toBe(true);
  });

  it("sends every reply to stdout through that loop", () => {
    const direct = WORKER_SOURCE.split("\n").filter(line => /\bwriteSync\(1,/.test(line));
    expect(direct).toEqual([]);
    expect(WORKER_SOURCE.match(/writeAllSync\(1, boundedControlBytes\(/g)).toHaveLength(2);
  });
});
