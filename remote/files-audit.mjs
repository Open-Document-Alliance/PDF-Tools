/**
 * A temporary, read-only check of the Files retention promise in production:
 * "held up to 2 hours for transfer, then deleted automatically"
 * (docs/REMOTE_FILES_PROFILE_2026-11-25.md, files-sweeper.mjs).
 *
 * It answers only while all of these hold, and with 404 otherwise:
 * - VERCEL_ENV is "production" (Previews cannot reach the production bucket);
 * - PDF_TOOLS_FILES_AUDIT_UNTIL is a valid ISO-8601 time with an offset, in the
 *   future and at most 4 hours away. It opens only during those 4 hours and
 *   closes for good once the time passes; a far-future value stays closed
 *   until its last 4 hours, so remove the variable after the check;
 * - a transfer bucket is connected and CRON_SECRET is configured;
 * - the request is a GET with the same bearer as the sweeper's cron.
 *
 * It lists the Files prefixes and returns, per prefix, only how many objects
 * there are, the age of the oldest in whole minutes (rounded up), and how many
 * had no readable age. Never an object key, URL, size, digest or content, and
 * it deletes nothing.
 */
import { createHash, timingSafeEqual } from "node:crypto";

import { FILES_PREFIXES } from "./file-store.mjs";

export const AUDIT_MAX_WINDOW_MS = 4 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const digest = value => createHash("sha256").update(String(value)).digest();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const notFound = () => json(404, { error: "not_found" });

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** True only for a real calendar time (no rollover such as Feb 30 or 24:00) that is in the future and within the window. */
export function auditWindowOpen(value, now = Date.now()) {
  const match = typeof value === "string" ? ISO_TIME.exec(value) : null;
  if (!match) return false;
  const [, year, month, day, hour, minute, second = "0", offsetHour = "0", offsetMinute = "0"] = match;
  const daysInMonth = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > daysInMonth
    || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return false;
  const until = Date.parse(value);
  return Number.isFinite(until) && until > now && until - now <= AUDIT_MAX_WINDOW_MS;
}

/** Count objects and the oldest age per Files prefix. Keys stay inside this function. */
export async function auditTransfers(store, { now = Date.now(), prefixes = FILES_PREFIXES } = {}) {
  const result = {};
  for (const prefix of prefixes) {
    let count = 0;
    let unknownAge = 0;
    let oldest = null;
    for await (const { key, lastModified } of store.list(prefix)) {
      if (!key?.startsWith(prefix)) continue;
      count += 1;
      if (!Number.isFinite(lastModified)) unknownAge += 1;
      else if (oldest === null || lastModified < oldest) oldest = lastModified;
    }
    result[prefix] = { count, oldestMinutes: oldest === null ? null : Math.max(0, Math.ceil((now - oldest) / MINUTE)), unknownAge };
  }
  return result;
}

export async function handleAuditRequest(request, { store, env = process.env, now = Date.now(), log = console.error, info = console.log } = {}) {
  if (env.VERCEL_ENV !== "production" || !auditWindowOpen(env.PDF_TOOLS_FILES_AUDIT_UNTIL, now) || !store || !env.CRON_SECRET) return notFound();
  // A wrong method or bearer gets the same 404, so the route's state is not visible from outside.
  const bearerMatches = timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${env.CRON_SECRET}`));
  if (request.method !== "GET" || !bearerMatches) return notFound();
  try {
    const prefixes = await auditTransfers(store, { now });
    info(`pdf-tools: files audit ${Object.entries(prefixes).map(([prefix, { count, oldestMinutes, unknownAge }]) => `${prefix} ${count} oldest ${oldestMinutes ?? "-"}m${unknownAge ? ` unknown-age ${unknownAge}` : ""}`).join(", ")}`);
    return json(200, { files: "audit", at: new Date(now).toISOString(), prefixes });
  } catch (error) {
    log(`pdf-tools: ERROR files audit failed: ${error?.name ?? "Error"}${error?.code ? ` ${error.code}` : ""}`);
    return json(500, { error: "audit_failed" });
  }
}
