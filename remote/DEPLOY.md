# Deploying the remote stateless MCP endpoint

Target: `https://mcp.opendocuments.ai/mcp`, on Open Document Alliance's Vercel
account. The twelve-tool service is live following the October 6 promotion of
the tested preview from PR #219. Direct-service checks passed; actual ChatGPT
attachment/download acceptance and directory submission are separate gates.
See [`../docs/OPENAI_HOSTED_CORE.md`](../docs/OPENAI_HOSTED_CORE.md).

## Before deploying

The six gates in [`../docs/REMOTE_STATELESS_PROFILE_2026-09-19.md`](../docs/REMOTE_STATELESS_PROFILE_2026-09-19.md)
come first. The focused tests bind the source contract, but gates 2 through 6
remain about the exact deployed artifact:
proven refusals against the live endpoint, a log audit, caps enforced before
allocation, documentation that matches, and a reproducible deploy.

## What runs

| File | Role |
|---|---|
| `server.mjs`, `document-tools.mjs` | Twelve tools over existing byte/extraction engines |
| `fetch-guard.mjs` | Pinned public connection, redirect/whole-body deadline, size cap |
| `isolated-tool.mjs`, `process-isolation.mjs`, `tool-child.mjs` | Per-call child process under an OS memory limit, parent deadline, concurrency admission and memory watchdog |
| `tool-worker.mjs` | Per-call worker thread, used only if the child-process boot check fails on an instance |
| `http.mjs` | `fetch(Request) => Response` handler, one server per request |
| `../api/mcp.js` | Vercel function that calls that handler |

## Deploy

1. Reuse ODA's existing `pdf-tools-remote` project. Verify the team, project,
   source commit and clean source; do not create an unrelated hosted service.
2. Root directory is the repository root, framework "Other", no build step.
3. Keep the explicit `vercel.json` includes for remote worker/shared engine
   files and native canvas/PDF.js assets. Inspect the deployed artifact and
   exercise actual worker dispatch, not just `tools/list`.
4. Create a preview without promoting production, then verify `initialize`:

   ```
   curl -s -X POST <preview>/api/mcp \
     -H 'content-type: application/json' \
     -H 'accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
   ```

5. Preserve the existing domain `mcp.opendocuments.ai` and its routing. A
   production promotion is a separate milestone. Route `/mcp` to the function:
   `https://mcp.opendocuments.ai/mcp` rather than `/api/mcp`.
6. Qualify the preview with conspicuously synthetic PDFs, readback of returned
   bytes, source/coverage checks and content-free refusals. Prefer synthetic
   forms and page operations without performing a signature. The historical
   `remote/smoke.mjs` stamp flow is not authority to create signing intent.
7. Before promoting, check the Preview's Node major and isolation mode. Its runtime log line `pdf-tools: tool isolation <mode> on node <version>` must show the same Node major as the `hosted-runtime` job in `.github/workflows/pull-request-gate.yml` (26 today), and the mode must be `process`: every `/mcp` tool response carries `x-pdf-tools-isolation: process`. A mismatch stops the promotion. The root `engines` range is open-ended, so Vercel builds on the newest Node major it offers. The child's fixed `ulimit -d` data limit was measured on Node 26: V8 reserves about 0.5 GiB of it at startup on that major, and the reservation can differ on another (`remote/process-isolation.mjs`). When Vercel moves to a new major, update and pass that CI job first, then deploy.

## After deploying, before submitting

- Read the function logs for one full run and confirm no document-derived value
  appears in any line (gate 3).
- Each tool call writes one line, `pdf-tools: call route=<public|sign> tool=<name|unknown> input=<file|files|pdf_url|pdf_base64|upload|multiple|none> outcome=<ok|refusal code|UNCODED|upload_required|THREW> ms=<n>`. Count these lines by tool and outcome to break down the tool error rate. An upload takes two calls, so leave `upload_required` lines out of the count. The line names keys and codes only, never argument values, URLs or file names; one that carries anything else is a gate 3 failure. A failed call that has a cause adds four fields: `error=<class> reason=<CODE> at=<remote|server file:line|none> dep=<package|none>`. They say why an INTERNAL_ERROR or PROCESSING_FAILED happened (the error class, an internal reason code such as `STACK_OVERFLOW` or `CHILD_EXIT_1`, the top frame in this repository, and the dependency the error came from). They are built from code only (remote/error-cause.mjs); a value in them that is not a class name, an upper-case code, a repository path or a package name is a gate 3 failure too.
- Test the intended host with explicitly supplied synthetic PDFs and actually
  download and reopen edited copies. Direct HTTP results do not establish
  ChatGPT or Muse acceptance. A signature is not required for these checks;
  signing remains subject to explicit user intent.
- Fill in the endpoint URL in `remote-mcp.md`, which is the documentation URL
  the submission form asks for.

## Three things this deployment had to learn

1. **Named method exports, not a default export.** A `default` export in `api/`
   is given the Node `(req, res)` signature and its return value is ignored, so
   a handler returning a `Response` hangs until the function times out. `api/mcp.js`
   exports `POST`, which selects the Web `fetch` style.
2. **The repository looks like a Jekyll site.** `_config.yml` makes Vercel run
   `jekyll build`, which fails. `vercel.json` sets `framework: null`, an empty
   build command, and serves `public/` so the repository's own files are never
   published.
3. **File tracing drops what PDF.js loads dynamically.** Without
   `includeFiles`, `@napi-rs/canvas` is missing and zone detection throws, and
   with the canvas alone but not `pdfjs-dist`'s `standard_fonts` and `cmaps`,
   text extraction silently finds nothing. Both are pinned by
   `functions["api/mcp.js"].includeFiles`.

## Notes

- Public `/mcp` needs no caller key. It stores no documents, except Files transfers (uploads and download copies), which the sweeper deletes within 2 hours; see [`../docs/REMOTE_FILES_PROFILE_2026-11-25.md`](../docs/REMOTE_FILES_PROFILE_2026-11-25.md). The optional
  `/mcp/connect` surface uses `PDF_TOOLS_CONNECT_SIGNING_SECRET` and signed
  app keys, without adding stored documents or user accounts. It fails closed
  when unconfigured. See [`../docs/REMOTE_CONNECT_API_KEYS.md`](../docs/REMOTE_CONNECT_API_KEYS.md)
  for activation, credential handling and rollback. Do not remove or expose an
  existing production secret when qualifying the public endpoint.
- The worker's 45-second parent deadline is below the configured 60-second
  invocation cap. V8 heap limits are not a total-memory cap or OS sandbox.
  Platform packaging, worker resolution and resource behavior need deployed
  evidence; a source-level cap is not proof of hosting capacity.
- Moving to other infrastructure later is a redeploy plus a DNS change, plus moving the Files transfer bucket and `files.opendocuments.ai`. Transfers live at most 2 hours, so there is no other state to migrate.
