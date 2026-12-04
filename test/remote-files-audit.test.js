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

describe("files audit (temporary production retention check)", () => {
  it("opens only for an explicit time in the future and at most 4 hours away", () => {
    expect(AUDIT_MAX_WINDOW_MS).toBe(4 * 60 * MINUTE);
    expect(auditWindowOpen(in2h, NOW)).toBe(true);
    expect(auditWindowOpen(new Date(NOW + AUDIT_MAX_WINDOW_MS).toISOString(), NOW)).toBe(true);
    expect(auditWindowOpen(new Date(NOW + AUDIT_MAX_WINDOW_MS + 1000).toISOString(), NOW)).toBe(false);
    expect(auditWindowOpen(new Date(NOW - 1000).toISOString(), NOW)).toBe(false);
    expect(auditWindowOpen(new Date(NOW).toISOString(), NOW)).toBe(false);
    for (const value of [undefined, "", "1", "true", String(NOW + MINUTE), "2026-12-05", "2026-12-05 13:00:00", "tomorrow"]) {
      expect(auditWindowOpen(value, NOW)).toBe(false);
    }
  });

  it("answers 404 outside production, without the window, without a bucket or without the cron secret", async () => {
    const store = await seededStore();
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
    expect(store.size()).toBe(2);
  });

  it("requires the cron bearer and GET while open", async () => {
    const store = await seededStore();
    for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: SECRET }]) {
      const response = await handleAuditRequest(get(headers), { store, env: open, now: NOW });
      expect(response.status).toBe(401);
    }
    const post = await handleAuditRequest(get(undefined, "POST"), { store, env: open, now: NOW });
    expect(post.status).toBe(405);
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
      prefixes: { "up/": { count: 0, oldestMinutes: null }, "dl/": { count: 2, oldestMinutes: 90 }, "claimed/": { count: 0, oldestMinutes: null } },
    });
    const everything = JSON.stringify(body) + lines.join("\n");
    expect(everything).not.toMatch(/secret-download-key|second-download-key/);
    expect(lines).toEqual(["pdf-tools: files audit up/ 0 oldest -m, dl/ 2 oldest 90m, claimed/ 0 oldest -m"]);
    expect(store.size()).toBe(2);
  });

  it("rounds ages up and ignores keys outside the prefix", async () => {
    const store = {
      async *list(prefix) {
        yield { key: `${prefix}a`, lastModified: NOW - 61 * 1000 };
        yield { key: "elsewhere/b", lastModified: NOW - 600 * MINUTE };
      },
    };
    expect(await auditTransfers(store, { now: NOW, prefixes: ["up/"] })).toEqual({ "up/": { count: 1, oldestMinutes: 2 } });
  });

  it("reports a listing failure without detail", async () => {
    const store = { async *list() { throw Object.assign(new Error("s3 said: up/key-in-message"), { name: "S3Error", code: "AccessDenied" }); } };
    const logged = [];
    const response = await handleAuditRequest(get(), { store, env: open, now: NOW, log: line => logged.push(line) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "audit_failed" });
    expect(logged).toEqual(["pdf-tools: ERROR files audit failed: S3Error AccessDenied"]);
  });

  it("is a separate short function in the Vercel configuration with no cron", async () => {
    const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
    expect(config.functions["api/files-audit.js"]).toEqual({ maxDuration: 30 });
    expect(config.crons.some(cron => cron.path.includes("files-audit"))).toBe(false);
  });
});
