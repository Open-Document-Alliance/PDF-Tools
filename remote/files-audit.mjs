/**
 * A temporary, read-only check of the Files retention promise in production:
 * "held up to 2 hours for transfer, then deleted automatically"
 * (docs/REMOTE_FILES_PROFILE_2026-11-25.md, files-sweeper.mjs).
 *
 * It answers only while all of these hold, and with 404 otherwise:
 * - VERCEL_ENV is "production" (Previews cannot reach the production bucket);
 * - PDF_TOOLS_FILES_AUDIT_UNTIL is an ISO-8601 time in the future and at most
 *   4 hours away, so a forgotten setting switches itself off;
 * - a transfer bucket is connected and CRON_SECRET is configured.
 * The caller must then send the same bearer as the sweeper's cron.
 *
 * It lists the Files prefixes and returns, per prefix, only how many objects
 * there are and the age of the oldest in whole minutes (rounded up). Never an
 * object key, URL, size, digest or content, and it deletes nothing.
 */
import { createHash, timingSafeEqual } from "node:crypto";

import { FILES_PREFIXES } from "./file-store.mjs";

export const AUDIT_MAX_WINDOW_MS = 4 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const digest = value => createHash("sha256").update(String(value)).digest();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const notFound = () => json(404, { error: "not_found" });

/** True only for an explicit ISO-8601 time that is in the future and within the window. */
export function auditWindowOpen(value, now = Date.now()) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const until = Date.parse(value);
  return Number.isFinite(until) && until > now && until - now <= AUDIT_MAX_WINDOW_MS;
}

/** Count objects and the oldest age per Files prefix. Keys stay inside this function. */
export async function auditTransfers(store, { now = Date.now(), prefixes = FILES_PREFIXES } = {}) {
  const result = {};
  for (const prefix of prefixes) {
    let count = 0;
    let oldest = null;
    for await (const { key, lastModified } of store.list(prefix)) {
      if (!key?.startsWith(prefix)) continue;
      count += 1;
      if (Number.isFinite(lastModified) && (oldest === null || lastModified < oldest)) oldest = lastModified;
    }
    result[prefix] = { count, oldestMinutes: oldest === null ? null : Math.max(0, Math.ceil((now - oldest) / MINUTE)) };
  }
  return result;
}

export async function handleAuditRequest(request, { store, env = process.env, now = Date.now(), log = console.error, info = console.log } = {}) {
  if (env.VERCEL_ENV !== "production" || !auditWindowOpen(env.PDF_TOOLS_FILES_AUDIT_UNTIL, now) || !store || !env.CRON_SECRET) return notFound();
  if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${env.CRON_SECRET}`))) return json(401, { error: "unauthorized" });
  try {
    const prefixes = await auditTransfers(store, { now });
    info(`pdf-tools: files audit ${Object.entries(prefixes).map(([prefix, { count, oldestMinutes }]) => `${prefix} ${count} oldest ${oldestMinutes ?? "-"}m`).join(", ")}`);
    return json(200, { files: "audit", at: new Date(now).toISOString(), prefixes });
  } catch (error) {
    log(`pdf-tools: ERROR files audit failed: ${error?.name ?? "Error"}${error?.code ? ` ${error.code}` : ""}`);
    return json(500, { error: "audit_failed" });
  }
}
