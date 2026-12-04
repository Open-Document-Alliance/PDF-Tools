import { transferStoreFromEnv } from "../remote/file-store.mjs";
import { handleAuditRequest } from "../remote/files-audit.mjs";
import { withOidcToken } from "../remote/oidc-context.mjs";

export const config = { runtime: "nodejs", maxDuration: 60 };

/**
 * Temporary read-only retention check for the Files enablement window.
 * 404 unless production, PDF_TOOLS_FILES_AUDIT_UNTIL is set and at most
 * 4 hours ahead, and a GET carries the cron bearer. Removed after enablement.
 */
export function GET(request) {
  return withOidcToken(request, () => handleAuditRequest(request, { store: transferStoreFromEnv() }));
}

export const POST = GET;
