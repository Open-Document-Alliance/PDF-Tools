import { handleProtectedMcp } from "../remote/connect-auth.mjs";

export const config = { runtime: "nodejs", maxDuration: 60 };

function handle(request) {
  return handleProtectedMcp(request, async (authorizedRequest) => {
    const { handleMcpFetch } = await import("../remote/http.mjs");
    // Files is offered on the public /mcp only (docs/REMOTE_FILES_PROFILE_2026-11-25.md, decision 4), so this route never asks for it.
    return handleMcpFetch(authorizedRequest, { files: false });
  });
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
export const OPTIONS = handle;
