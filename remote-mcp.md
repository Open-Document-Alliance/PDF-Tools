---
title: PDF Tools Remote MCP
description: The hosted PDF Tools MCP endpoint for AI agents, what it does, and what it does not keep.
---

# PDF Tools Remote MCP

> The endpoint is deployed and the properties below are what it does, except
> where a section says it is not yet enabled. Its
> behavioral contract, and the tests that bind it, are in the repository.

PDF Tools is an open source toolkit for reading and working with PDFs. It exists in two
forms, and the difference matters:

| | Where it runs | What it can reach | What it keeps |
|---|---|---|---|
| **Desktop extension** ([.mcpb](https://github.com/Open-Document-Alliance/PDF-Tools/releases/latest)) | On your own computer | Folders you have allowed | Your files stay yours; saved profiles and signatures live on your machine |
| **Remote MCP** (this page) | On a server | Only the document sent with each request | Nothing from attachments, URLs or inline PDFs; uploaded files and download copies are held up to 2 hours, then deleted |

If you want PDF Tools to work on files already on your computer, use the desktop
extension. The remote endpoint exists for agents that have no access to your
filesystem, such as a hosted assistant working from a link or an attachment.

## Endpoint

- Transport: Streamable HTTP (MCP)
- URL: `https://mcp.opendocuments.ai/mcp`
- Authentication: none on this public endpoint
- Protocol revisions: as published by the server's `initialize` response
- Skill: on 2026-07-28 connections the server also offers `skill://pdf-tools-hosted/SKILL.md`, a short guide to using these tools well

## Tools

The twelve-tool service below is deployed following the October 6 promotion.
Direct-service checks passed for reading, forms and returned PDF copies. This
does not establish native ChatGPT attachment/download acceptance or directory
submission; see
[the hosted-core qualification record](docs/OPENAI_HOSTED_CORE.md).

| Tool | What it does |
|---|---|
| `get_pdf_info` | Reports source identity, page count and bounded document observations |
| `read_pdf_pages` | Reads text from an explicit page range and reports coverage and gaps |
| `search_pdf_text` | Finds literal matches within an explicit page range |
| `convert_pdf_to_markdown` | Converts selected pages to source-backed Markdown with extraction warnings |
| `select_pdf_pages` | Creates a copy with selected unique pages in the requested order |
| `rotate_pdf_pages` | Creates a copy with exact pages rotated by 90, 180 or 270 degrees |
| `merge_pdfs` | Creates a copy from 2 to 5 explicitly supplied PDFs in order |
| `read_form_fields` | Lists form fields with names, types and current values |
| `fill_form` | Fills named fields and returns the filled document |
| `detect_signature_zones` | Finds where a signature, initials, printed name or date belongs, with coordinates |
| `apply_signature` | Stamps a typed signature at a zone |
| `flatten_form` | Makes filled values permanent page content |

Single-document tools accept one input: a real host-provided `file` attachment
descriptor, an authorized `pdf_url`, actual inline `pdf_base64` bytes, or, for a
host that uploads files through a file transfer (see File transfers below), an
`upload`.
`merge_pdfs` accepts a `files` array of real attachment descriptors. A filename
or digest alone is not file access; the host must supply the bytes or a usable
download URL. Never publish a private document just to make its URL accessible.

Reading, search and Markdown cover at most 10 pages per call and default to
page 1. No OCR is performed. Preserve reported extraction gaps and do not call
unexamined or image-only pages complete. Selection and merging copy page content,
not document-level forms, bookmarks or metadata; detected signature fields and
XFA documents are refused for these page-copy operations.

New document results default to inline base64 for machine clients. With
`output_mode: "download"`, bytes are in widget metadata rather than the model
response, and compatible hosts can show a user-initiated download card. The
user must actually receive and reopen the file; a card or digest alone is not
successful download proof. When the host accepts file transfer downloads, a
returned PDF comes back as a file transfer download instead, whatever
`output_mode` says. The hosted edition has no local-folder access, full desktop
viewer, saved extraction workspace, profiles or Lumin signing.

## File transfers

A host that supports the MCP Files extension can upload a PDF straight to transfer storage, one PDF per call, and a result can come back as a download. Uploaded files and download copies are held up to 2 hours for transfer, then deleted automatically. Nothing else is kept: no index of files and no copy after deletion. File transfers are offered on the public `/mcp` only, not on `/mcp/connect` or `/mcp/sign`, and `merge_pdfs` takes no uploads. Details: [Remote Files profile](docs/REMOTE_FILES_PROFILE_2026-11-25.md).

**Setting up file transfers in Claude.** Claude transfers files only for a connector added from the Connectors Directory. A connector added by its URL is not linked to the listing, so Claude sends it no files; the tools still accept a PDF by URL or as inline bytes. On Team and Enterprise plans, an Owner also turns on **File uploads to connectors**, **File downloads from connectors**, or both, under Organization settings > Connectors > File transfers. Some organizations cannot use file transfers, for example those with HIPAA settings, zero data retention, customer-managed encryption keys, an IP allowlist, or a default workspace that keeps data outside the US. See Anthropic's [connector file transfer guide](https://claude.com/docs/connectors/building/files).

## What this service does not do

**It does not store a document you send as an attachment, by URL or inline.** Bytes exist in memory for the length of one request. There is no database and no cache. Apart from file transfers (above), there is no download link that outlives the response.

**The public endpoint does not know who you are.** It requires no accounts,
API keys or sessions. Apart from the two calls of one file transfer upload,
which are linked by an encrypted state the host passes back, nothing associates
one request with another.

An optional, separately configured [Vercel Connect surface](docs/REMOTE_CONNECT_API_KEYS.md)
uses account-free app keys at `/mcp/connect`. It requires maintainer activation
and returns 503 until configured. Keys are signed capabilities for stateless
processing, never access to stored records. The public `/mcp` remains available
without a key. Both surfaces use the same document-processing tools and limits.

**It does not log your content.** Operational logs record tool names, byte
counts, durations and error classes. They do not record document bytes,
extracted text, field names, field values, filenames, or the URLs you supply.

**It does not train anything.** No model is trained, fine-tuned or evaluated on
documents sent to this service.

**It creates a visible stamp, not a cryptographic signature.** `apply_signature`
draws a visible signature onto the page and records the signer, the time and the
person's stated intent in the document's metadata. That is a stamp, not a
cryptographic signature and not a certificate-backed one. PDF Tools does not
determine the stamp's legal validity. Lumin signing is not part of this public
endpoint; see [Signing with Lumin](#signing-with-lumin-separate-surface-not-yet-enabled).

**It does not accept passwords.** Encrypted documents are refused rather than
decrypted, because handling a password means accepting a secret. The local
PDF Tools server (Claude plugin or desktop app) handles encrypted files on your
own machine.

## Limits and refusals

| Limit | Value |
|---|---|
| Document fetched from a URL | 25 MB |
| Document sent inline (`pdf_base64`) | 3 MB |
| Document uploaded through a file transfer | 25 MB, one PDF per call |
| Starting a file transfer upload | Rate limited; over the limit a call gets `UPLOAD_RATE_LIMITED`, and if the limit cannot be checked, `UPLOAD_UNAVAILABLE`. Both can be retried, and a URL or inline PDF still works |
| Maximum pages | 200 |
| Merge input count | 2 to 5 PDFs |
| Combined merge input | 25 MB and 200 pages across all inputs |
| Reading, search or Markdown range | 10 pages per call |
| Returned PDF copy | 3 MB |
| Download deadline | 15 seconds across DNS, headers, redirects and body; shared across merge inputs |
| Hosted operation deadline | 45 seconds, parent terminates the per-call process |
| Hosted concurrency | 2 active calls per service instance, no waiting document queue |
| Hosted memory per call | Each call runs in its own process under an operating-system memory limit (about 1 GB usable); a call that exceeds it returns `MEMORY_LIMIT` |
| Redirects followed | 3 |

The two document limits differ because they are set by different things. A
document we fetch is bounded by this service. A document sent inline rides
inside the request, and the host rejects a request body above roughly 4.5 MB
before this service sees it, which after base64 leaves about 3 MB of PDF. A
finished document travels back the same way, so a result much above 3 MB may
fail on the way out even when the input arrived by URL.

Three ways around it, in order of preference: pass a URL, which this service
fetches itself; upload the PDF through a file transfer, where the host supports
it; or run PDF Tools on the machine that holds the file. The first two lift the
limit on what you send; the returned copy stays limited to 3 MB. The
local PDF Tools server (Claude plugin or desktop app) has no such ceiling
because nothing crosses a network.

The URL fetcher refuses anything other than `http` and `https`, refuses private,
loopback, link-local and similar network ranges after resolving the name and
again after every redirect, and refuses a response whose bytes are not a PDF.

Hard input, admission and output limits fail with typed errors. Text extraction
may instead return partial results when item or character budgets are reached;
preserve its status, truncation and gap warnings. When the service cannot prove
something, it says so: filling a form never claims the form is complete or ready
to submit.

## Signing with Lumin (separate surface, not yet enabled)

A second endpoint, `https://mcp.opendocuments.ai/mcp/sign`, lets a person send a PDF for signature through [Lumin Sign](https://www.luminpdf.com/) from Claude. It is separate from the public endpoint above, which stays account-free and unchanged. Until it is enabled, every signing path answers 503. Its contract is `docs/REMOTE_SIGNING_PROFILE_2026-11-25.md`.

**This surface stores nothing.** It offers no file transfers. Connecting to Lumin happens through OAuth, but this service keeps no accounts, sessions or token tables. The Lumin authorization travels encrypted inside the token your AI app holds, and the service opens it only for the request it arrives with. Revoke access at Lumin, and it ends.

**It knows who you are only through Lumin, and only per request.** The public endpoint's "does not know who you are" property does not apply here: signing needs your Lumin authorization. Nothing associates one request with another on this service's side.

**Your document leaves only when you confirm the send.** Preparing a request draws visible "sign here" boxes and shows you the recipients, the disclosure and an exact confirmation statement. Nothing is sent until you give that statement. Then this service makes one request to Lumin with the prepared PDF and the names and email addresses you listed, and Lumin emails the signers. From that point Lumin's [terms](https://www.luminpdf.com/terms-of-use/) and [privacy policy](https://www.luminpdf.com/privacy-policy/) apply to the document.

**It never resends on its own.** A send is attempted once. If the outcome is unknown, check Lumin before sending again.

**Logs stay content-free.** As on the public endpoint, logs carry no document bytes, text, field values, filenames or URLs, and also no tokens, codes, recipient names or email addresses.

## Fair use

The endpoint is unauthenticated and free. Please keep automated use
proportionate. Starting a file transfer upload is always rate limited (see Limits and
refusals). Persistent abuse is answered with further rate limits, and if that
proves insufficient the service will require a key.

## Terms and privacy

The [privacy policy](https://www.opendocuments.ai/privacy-policy) and
[terms of service](https://www.opendocuments.ai/terms-of-service) of Open
Document Alliance LLC govern this endpoint.

## Source and contact

The server is open source, MIT licensed, in
[Open-Document-Alliance/PDF-Tools](https://github.com/Open-Document-Alliance/PDF-Tools)
under `remote/`. Its behavioral contract is
`docs/REMOTE_STATELESS_PROFILE_2026-09-19.md`, with file transfers in
`docs/REMOTE_FILES_PROFILE_2026-11-25.md`, in the same repository.

Report a bug or a security issue through the repository's
[issues](https://github.com/Open-Document-Alliance/PDF-Tools/issues) or the
contact in `SECURITY.md`.
