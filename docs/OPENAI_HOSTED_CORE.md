# Hosted PDF Tools submission candidate

Status: the twelve-tool hosted service is live after the October 6 promotion;
native ChatGPT attachment/download acceptance and submission are not established.
Bead `pdf-toolkit-mcp-lbaw` owns this tranche.

PR #219 merged as `39ff1fdf192220e51bc83313fc7d2506e1ded29b` after both
full CI gates passed. The reviewed source was
`11df11068a5773c06c324f9bca28635869d120a1`; Vercel promoted the qualified
preview without rebuilding. Fourteen direct-service checks passed on the
public endpoint, with returned PDFs independently reopened. This is deployment
and direct-service evidence, not a native host test, review video or submission.
Later source-preparation statements below describe the historical checkpoint.

Mat chose a broader PDF Tools offering instead of a forms-only flagship. The
existing hosted service is reused, not replaced with a new stored-document
service. The local product, local package and existing portal draft are preserved.
`plugins/pdf-forms` remains a historical test profile, not the current flagship.

The primary Apps archetype is submission-ready. The existing stateless backend
is adapted directly; a small vanilla MCP Apps output card follows the current
official bridge example instead of importing the full desktop viewer.

## Candidate capability boundary

The server now declares twelve tools: the existing five form/stamp operations
plus `get_pdf_info`, `read_pdf_pages`, `search_pdf_text`,
`convert_pdf_to_markdown`, `select_pdf_pages`, `rotate_pdf_pages` and `merge_pdfs`.
The input descriptor declares OpenAI's complete `file` object contract, with
`download_url`, `file_id`, optional `mime_type` and optional `file_name`.
Merging takes a bounded array of those objects. Actual HTTPS attachment bytes
are fetched through the existing private-network guard, never synthesized.

Reading, search and Markdown conversion reuse the current source-backed
extraction engine. Coverage is explicit, ranges are limited to ten pages,
and image-only or unsupported content is not called complete. No OCR or
full saved Verified Extraction Workspace is added by this adapter.

Page operations return new copies. Selection and merging preserve page
content, not document-level forms, bookmarks or metadata. Detected signature
fields and XFA sources are refused for these mutations; this is not a claim to
detect or validate every possible cryptographic signature.

PDF output is bounded to 3 MB. In `output_mode: "download"`, bytes are carried
only in widget metadata and the model sees their exact identity and size.
The card rehashes those bytes and offers a user-initiated download. When the
host offers `ui/download-file`, as Claude does where it supports downloads, the
click goes through the host's download dialog, because Claude's card frame is
sandboxed without `allow-downloads` and a Blob link there starts nothing.
Elsewhere the card falls back to a Blob link and says what to look for if
nothing starts.
`inline` preserves the existing base64 machine-client contract and is the
backwards-compatible default. The onboarding skill selects download mode for
user-facing copies. The widget makes no new network request and stores no
document. A rendered link is not proof the user received the file.

## Build and qualification

Build with `node scripts/build-hosted-core-plugin.mjs <fresh-output-path>`.
The internal package slug is `pdf-tools-hosted` to preserve the existing local
draft; its user-facing name is PDF Tools. The URL is the existing
`https://mcp.opendocuments.ai/mcp`. The ZIP contains no local command server or
dependencies. Its provenance records the exact source and unaccepted host gate.

Source tests, direct HTTP protocol tests, production deployment, host discovery,
actual attachment input, actual downloaded output, portal upload, and public
review are distinct evidence. The previous five-tool deployment is superseded;
complete native host tests, a walkthrough and the remaining portal gates before
submission. No public claim or comparison
with other extraction products follows from these adapter tests.

Hosted downloads pin their connection to the admitted DNS result. A single
15-second budget covers DNS through the complete body, across redirects and
merge inputs. Public HTTP tool calls use a fresh worker with a 45-second
parent-enforced termination deadline and two-worker per-instance limit, without
queuing documents. Worker V8 heap limits do not cap external buffers or make an
OS security sandbox. The layout's 20-second deadline remains cooperative inside
that worker. MCP request cancellation also terminates the worker; an uncertain
termination conservatively holds capacity. Local worker termination is not
deployed-worker packaging proof.
Host native file support and sandbox download behavior must also be measured,
not assumed from metadata.

October 6 candidate checks passed 199 focused and adjoining tests on Silverbook
with Node 22.23.2 and one Vitest worker. Independent source review found and
then confirmed fixes for XFA page-copy refusal, cancellation of a queued output
card, and typed Markdown output-budget refusal. Direct HTTP-handler tests cover
discovery, real synthetic PDF input, output metadata and the UI resource.

`scripts/build-hosted-output-harness.mjs <fresh-directory>` builds a synthetic
local HTTP and MCP Apps bridge simulation. In an isolated browser, the card
rendered and its download produced the exact independently reparsed PDF with
pages 3 and 1 in that order. This is local browser/download proof, not ChatGPT
attachment, iframe-CSP, file-return or submission acceptance. Production remains
unchanged until a separately verified deployment milestone.

## Official implementation sources

- [OpenAI file inputs and runtime reference](https://developers.openai.com/plugins/reference#file-apis)
- [MCP server and file input contract](https://developers.openai.com/plugins/build/mcp-server)
- [MCP Apps UI and vanilla bridge example](https://developers.openai.com/plugins/build/chatgpt-ui)
- [Plugin extensions and local versus hosted integration](https://developers.openai.com/plugins/build/extensions)

The original forms qualification remains valid for its exact old source and
production version. It is not evidence of the new tools or native host output.
