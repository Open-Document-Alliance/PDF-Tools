import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { createMemoryFileStore } from "../remote/file-store.mjs";
import { AUDIT_MAX_WINDOW_MS, auditTransfers, auditWindowOpen, handleAuditRequest } from "../remote/files-audit.mjs";

const MINUTE = 60 * 1000;
const NOW = Date.parse("2026-12-05T12:00:00Z");
const SECRET = "s3cret-for-tests";
const in2h = new Date(NOW + 2 * 60 * MINUTE).toISOString();
const open = { VERCEL_ENV: "production", CRON_SECRET: SECRET, PDF_TOOLS_FILES_AUDIT_UNTIL: in2h };
const get = (headers = { authorization: `Bearer ${SECRET}` }, method = "GET") => new Request("http://localhost/api/files-audit", { method, headers });

async function seededStore() {
  let clock = NOW - 90 * MINUTE;
  const store = createMemoryFileStore({ clock: () => clock });
  await store.putResult("dl/secret-download-key", [1, 2, 3]);
  clock = NOW - 5 * MINUTE;
  await store.putResult("dl/second-download-key", [4]);
  return store;
}

function spyStore(inner) {
  const calls = [];
  return { calls, list: prefix => { calls.push(prefix); return inner.list(prefix); } };
}

describe("files audit (temporary production retention check)", () => {
  it("opens only for a real time with an offset, in the future and at most 4 hours away", () => {
    expect(AUDIT_MAX_WINDOW_MS).toBe(4 * 60 * MINUTE);
    expect(auditWindowOpen(in2h, NOW)).toBe(true);
    expect(auditWindowOpen("2026-12-05T13:30Z", NOW)).toBe(true);
    expect(auditWindowOpen("2026-12-05T07:30:00-05:00", NOW)).toBe(true);
    expect(auditWindowOpen("2026-12-05T18:30:00+05:30", NOW)).toBe(true);
    expect(auditWindowOpen(new Date(NOW + AUDIT_MAX_WINDOW_MS).toISOString(), NOW)).toBe(true);
    expect(auditWindowOpen(new Date(NOW + AUDIT_MAX_WINDOW_MS + 1000).toISOString(), NOW)).toBe(false);
    expect(auditWindowOpen(new Date(NOW - 1000).toISOString(), NOW)).toBe(false);
    expect(auditWindowOpen(new Date(NOW).toISOString(), NOW)).toBe(false);
    for (const value of [undefined, "", "1", "true", String(NOW + MINUTE), "2026-12-05", "2026-12-05 13:00:00", "2026-12-05T13:00:00", "tomorrow"]) {
      expect(auditWindowOpen(value, NOW)).toBe(false);
    }
  });

  it("refuses dates that would roll over to another day", () => {
    const feb = Date.parse("2027-02-28T22:00:00Z");
    expect(auditWindowOpen("2027-02-28T23:30Z", feb)).toBe(true);
    for (const value of ["2027-02-29T00:30Z", "2027-02-30T00:00Z", "2026-11-31T00:00Z", "2027-02-28T24:00Z", "2027-02-28T23:60Z", "2027-02-28T23:30:60Z", "2027-13-01T00:00Z", "2027-02-28T23:30+24:00"]) {
      expect(auditWindowOpen(value, feb)).toBe(false);
    }
    const leap = Date.parse("2028-02-28T23:00:00Z");
    expect(auditWindowOpen("2028-02-29T01:00Z", leap)).toBe(true);
    // Date.parse alone would accept these (they roll over to a time inside the window); only the calendar check refuses them.
    const nov = Date.parse("2026-11-30T22:00:00Z");
    expect(Number.isFinite(Date.parse("2026-11-31T00:00Z"))).toBe(true);
    expect(auditWindowOpen("2026-11-31T00:00Z", nov)).toBe(false);
    expect(auditWindowOpen("2026-11-30T24:00Z", nov)).toBe(false);
    expect(auditWindowOpen("2026-12-01T00:00Z", nov)).toBe(true);
  });

  it("answers 404 outside production, without the window, without a bucket or without the cron secret, and lists nothing", async () => {
    const store = spyStore(await seededStore());
    const cases = [
      { ...open, VERCEL_ENV: "preview" },
      { ...open, VERCEL_ENV: undefined },
      { ...open, PDF_TOOLS_FILES_AUDIT_UNTIL: undefined },
      { ...open, PDF_TOOLS_FILES_AUDIT_UNTIL: new Date(NOW - MINUTE).toISOString() },
      { ...open, PDF_TOOLS_FILES_AUDIT_UNTIL: new Date(NOW + 5 * 60 * MINUTE).toISOString() },
      { ...open, CRON_SECRET: undefined },
    ];
    for (const env of cases) {
      const response = await handleAuditRequest(get(), { store, env, now: NOW, info: () => {} });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    const noBucket = await handleAuditRequest(get(), { store: null, env: open, now: NOW });
    expect(noBucket.status).toBe(404);
    expect(store.calls).toEqual([]);
  });

  it("answers the same 404 to a wrong bearer or method while open, and lists nothing", async () => {
    const store = spyStore(await seededStore());
    for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: SECRET }]) {
      const response = await handleAuditRequest(get(headers), { store, env: open, now: NOW });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    const post = await handleAuditRequest(get(undefined, "POST"), { store, env: open, now: NOW });
    expect(post.status).toBe(404);
    expect(await post.json()).toEqual({ error: "not_found" });
    expect(store.calls).toEqual([]);
  });

  it("returns counts and oldest ages per prefix only, never keys, and deletes nothing", async () => {
    const store = await seededStore();
    const lines = [];
    const response = await handleAuditRequest(get(), { store, env: open, now: NOW, info: line => lines.push(line) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toEqual({
      files: "audit",
      at: new Date(NOW).toISOString(),
      prefixes: {
        "up/": { count: 0, oldestMinutes: null, unknownAge: 0 },
        "dl/": { count: 2, oldestMinutes: 90, unknownAge: 0 },
        "claimed/": { count: 0, oldestMinutes: null, unknownAge: 0 },
      },
    });
    const everything = JSON.stringify(body) + lines.join("\n");
    expect(everything).not.toMatch(/secret-download-key|second-download-key/);
    expect(lines).toEqual(["pdf-tools: files audit up/ 0 oldest -m, dl/ 2 oldest 90m, claimed/ 0 oldest -m"]);
    expect(store.size()).toBe(2);
  });

  it("rounds ages up, ignores keys outside the prefix, and counts objects with no readable age", async () => {
    const store = {
      async *list(prefix) {
        yield { key: `${prefix}a`, lastModified: NOW - 61 * 1000 };
        yield { key: `${prefix}b`, lastModified: Number.NaN };
        yield { key: "elsewhere/c", lastModified: NOW - 600 * MINUTE };
      },
    };
    expect(await auditTransfers(store, { now: NOW, prefixes: ["up/"] })).toEqual({ "up/": { count: 2, oldestMinutes: 2, unknownAge: 1 } });
    const lines = [];
    await handleAuditRequest(get(), { store, env: open, now: NOW, info: line => lines.push(line) });
    expect(lines[0]).toContain("up/ 2 oldest 2m unknown-age 1");
  });

  it("reports a listing failure without detail", async () => {
    const store = { async *list() { throw Object.assign(new Error("s3 said: up/key-in-message"), { name: "S3Error", code: "AccessDenied" }); } };
    const logged = [];
    const response = await handleAuditRequest(get(), { store, env: open, now: NOW, log: line => logged.push(line) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "audit_failed" });
    expect(logged).toEqual(["pdf-tools: ERROR files audit failed: S3Error AccessDenied"]);
  });

  it("is a separate function, as long as the sweeper's, with no cron", async () => {
    const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
    expect(config.functions["api/files-audit.js"]).toEqual({ maxDuration: 60 });
    expect(config.crons.some(cron => cron.path.includes("files-audit"))).toBe(false);
    const route = await import("../api/files-audit.js");
    expect(route.config).toEqual({ runtime: "nodejs", maxDuration: 60 });
    expect(route.POST).toBe(route.GET);
  });
});
