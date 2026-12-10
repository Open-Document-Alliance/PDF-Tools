# PDF Toolkit MCP - Development Guide

## Active Kepano / Shannon Work

Before continuing the current extraction-improvement tranche, read
`docs/handoffs/KEPANO_SHANNON.md`. The crucial starting fact is that Kepano's
example is Shannon's *A Mathematical Theory of Communication* PDF; it is not a
separate example to locate.

This document provides essential context for Claude and other AI assistants when working on the PDF Toolkit extension.

## Project Overview

PDF Toolkit is a Claude Desktop extension (MCPB) and MCP server that enables automated PDF form filling, bulk processing, and data extraction. Published in the official Claude Desktop Extension Directory.

### Key Features
- List PDF files in directories
- Read form fields from PDFs (text, checkboxes, dropdowns, radio buttons)
- Fill PDF forms programmatically
- Save filled PDFs to new files
- Password-protected PDFs: read through PDF.js or qpdf, and changed through qpdf with the document's own protection restored on save (see `## Password Support`)
- Bulk fill from CSV files
- Profile system for reusable data
- Extract data from PDFs to CSV
- Form validation
- PDF.js text-layer extraction and page/region rendering for visual inspection

## Technical Architecture

### Technology Stack
- **Runtime**: Node.js (ES modules)
- **PDF Libraries**: pdf-lib, pdfjs-dist
- **Raster Rendering**: @napi-rs/canvas
- **Protocol**: MCP (Model Context Protocol)
- **Extension Format**: MCPB (built via `mcpb pack`)

### Important Files
- `server/index.js` - Main MCP server implementation (all tool definitions and helpers). Prefer incremental updates over rewrites.
- `manifest.json` - Claude Desktop extension metadata and UI stub. Update versions alongside package.json.
- `manifest.mcpb.json` - MCPB packaging manifest
- `package.json` - Node.js dependencies
- `pdf-toolkit-mcp-share/` - Shareable package for Cursor users. Mirror changes from server/index.js when APIs evolve.
- `example-fw9.pdf` - Sample form for smoke tests. Keep anonymized assets only.
- `docs/MAINTAINERS.md` - Maintainer onboarding and operations
- `docs/RELEASE.md` - Release checklist
- `server/qpdf-decrypt.js` - The only path by which PDF Tools decrypts. Owns the
  password rules, the `/P` permission enforcement, the encrypted-input size cap,
  the one-at-a-time queue, and the 30-second deadline. It does not run qpdf
  itself. It also owns re-protection: restoring a source's own encryption onto
  the bytes a mutation produced, and proving the protection is unchanged before
  anything is written. See `## Password Support`.
- `server/qpdf-decrypt-worker.js` - The worker thread that does. The only module
  that loads the qpdf runtime, and never on the server's own thread. Decides
  nothing: it runs the qpdf passes the wrapper asks for and reports opaque
  reason codes.
- `vendor/qpdf-wasm/` - Reproducible QPDF WebAssembly build recipe. The
  promoted artifact under `vendor/qpdf-wasm/runtime/` is shipped in both the
  MCPB and the share ZIP at that same path, and is loaded by **exactly one
  module**, `server/qpdf-decrypt-worker.js`, which is started from exactly one
  place, `server/qpdf-decrypt.js` — a second importer, or a second starter,
  would bypass the safety rules and fails the artifact test. Do not
  hand-edit `runtime/` or `runtime.provenance.json`; regenerate them with
  `node scripts/vendor-qpdf-wasm-runtime.mjs <extracted-build-directory>`.
  `npm run qpdf-wasm:verify` is a ~45-minute Docker release gate and must stay
  out of `npm test`; the fast binding lives in
  `test/qpdf-wasm-runtime-artifact.test.js`.

## Module Format: ESM

The project uses ES modules (`"type": "module"` in package.json):
- Use `import`/`export` syntax
- Dynamic `await import()` for lazy-loaded dependencies (pdfjs-dist, @napi-rs/canvas)
- The MCP SDK, MCPB runtime, and Claude Desktop all support ESM

## Password Support

**pdf-lib does not decrypt. PDF.js does, and the qpdf runtime now does for both
the read-only tools and the write tools.** `pdf-lib` 1.17.1 ships no decryption
of any kind: `PDFDocument.load` has no `password` option, it throws
`EncryptedPDFError` on an encrypted document, and `{ ignoreEncryption: true }`
returns an unusable document that fails on the first page access. `pdfjs-dist`
5.4.624 does accept `{ password }` and opens the same document correctly.

`read_pdf_fields`, `validate_pdf`, and `extract_to_csv` decrypt through the
vendored qpdf WebAssembly runtime before handing plaintext to pdf-lib. They only
ever read: none writes a PDF back. Decrypted bytes stay in memory and are never
written to disk.

All read-only pdf-lib parsing and form traversal runs in the bounded isolated
worker, including viewer/active-document metadata and host-import validation.
The MCP entrypoint receives only source-bound JSON observations, never a live
PDFDocument or decrypted bytes. The three decrypting reads release plaintext
inside the worker on every exit. See `docs/MAINTAINERS.md` for the isolation
contract and the temporary original-byte source used for host imports.

**The mutation tools decrypt too, and put the protection back.** Every tool in
`PDF_LIB_MUTATION_TOOL_NAMES` decrypts its source, lets pdf-lib change the
plaintext, and then restores the source's own encryption with qpdf's
`--copy-encryption` before anything is written. That reproduces `/O`, `/OE`,
`/U`, `/UE`, `/P`, `/R`, `/V`, `/ID` and the crypt filters verbatim, including
an owner password the process never learned, and the result is verified against
the source's protection before it is staged. Two rules follow:

- **Protection in, protection out.** There is no `remove_password` or
  `output_encryption` parameter, and no default to argue about. A document that
  cannot be faithfully re-protected fails the operation; nothing ever writes a
  decrypted copy of an encrypted document.
- **A denied `/P` needs the owner password.** If the document's permissions deny
  what the operation does, only the owner password authorises it — the user
  password proves you may open the document, not that you may override its
  owner. Each tool requires the bit matching what it does: `modifyforms` to fill
  a form, `modifyassembly` for page manipulation, `modify` for stamping (which
  draws into the page content stream, so it is bit 4 and not the annotation
  bit). See `ENCRYPTED_WRITE_OPERATIONS` in `server/qpdf-decrypt.js`. This is
  the *write* rule; reads do not consult `/P` at all (see below).

`merge_pdfs` refuses unless every source carries byte-identical protection,
because N sources with different or absent encryption make "the source's
encryption" undefined. The refusal names both routes that work — sources whose
`/Encrypt` dictionary really is one dictionary (copies of one protected
document, or the parts `split_pdf` made of it), or unprotected copies the
caller re-protects afterwards — and names the trap, because encrypting two
documents in two qpdf runs with one password does *not* produce one protection:
`/O` and `/U` mix in per-run material (a random salt at `/R` 6, the document's
own `/ID` at `/R` 4 and below).

All three phases run inside the isolated pdf-lib child, with qpdf on its own
worker thread. That placement is forced: the child stages its output to disk, so
protection has to be restored before staging, and decrypting in the same process
then keeps plaintext from crossing any process boundary.

**Decryption runs on a worker thread, never on the server's.** qpdf-wasm's
`callMain` is synchronous and cannot be interrupted by the thread that called
it, so an in-process `setTimeout` deadline could not fire until the work it was
meant to bound had already finished. Since the size cap bounds *bytes* while
qpdf's cost tracks *objects*, a lawful 14.3 MiB encrypted document built from
800,000 tiny objects spends over five seconds inside one `callMain` — and
nothing bounds object count. `server/qpdf-decrypt.js` therefore starts
`server/qpdf-decrypt-worker.js` per request and destroys it with
`worker.terminate()`, which is the only thing that actually stops WebAssembly
mid-flight. Measured: deadlines of 100 ms, 250 ms, 1 s, 2.5 s and 4 s against
that document each land within ~60 ms of themselves, and the process then burns
under 1 ms of further CPU over the next 2 seconds — against the 4 seconds of CPU
the same decrypt costs when it is allowed to finish.

**Deadline: 30 seconds**, matching `DEFAULT_TIMEOUT_MS` in
`server/pdf-lib-subprocess.js`. It bounds how long a hostile document may hold
the decryption queue and a core, not how long the server is unresponsive — the
server's thread is free throughout. Plaintext crosses no new boundary: the
worker is a thread in the same process and hands the decrypted bytes over
through `postMessage`'s transfer list, which moves ownership of the same pages
rather than serializing them. Handing plaintext *between* the server and the
pdf-lib child would have forced it through a pipe or a staged file, which is
exactly what the design avoids — so a mutation runs all three phases (decrypt,
change, re-protect) inside the child, with the qpdf worker started there.

Isolation costs a roughly constant **45-65 ms per decryption** — worker start,
a fresh runtime instantiation, and the message round trip. Measured on
macOS/arm64: an 84 KB document goes from 32 ms to 81 ms, a 1 MB one from 68 ms
to 110 ms, and a 14.6 MiB one from 671 ms to 734 ms. Back-to-back decryptions
pay an extra ~55 ms because the queue is held until the previous worker is gone,
which is deliberate: one qpdf heap at a time is what the size cap assumes.
Isolation does **not** improve the memory picture; see the size-cap note below.

**The scope rule.** Decryption is not a "remove the password" facility:

- Correct password supplied → decrypt and proceed.
- Wrong password supplied → fail, saying the password was not accepted. The
  empty string counts as *no password*, so it cannot be used to claim
  credentialed access to a document whose user password is empty. A password
  containing a line break is refused outright: it cannot be represented in the
  single-line password file that keeps passwords off the command line.
- **No password supplied, document opens with an empty user password** (the
  owner-locked shape: opens freely, `/P` denies modification) → the *read*
  proceeds; a *write* proceeds only if `/P` grants the bit it needs. qpdf can
  decrypt, edit, and re-lock such a document with identical `/P` and `/R` and no
  password at all, and PDF Tools must not become a tool for that — which is what
  the write rule and "protection in, protection out" prevent.
- Not encrypted → unchanged. pdf-lib is tried first, so no qpdf module is
  instantiated and there is no measurable cost.

**`/P` governs writes. It does not govern reads.** That is one rule, stated once
in `pdfPermissionRefusal` in `server/qpdf-decrypt.js`, which is the only
function in `server/` that reads `encryption.capabilities`. The read tools once
required `/P` bit 5 (`extract`); the requirement was removed because it could
not be applied to the family it belonged to. It only ever bound the three qpdf-
backed reads, while every PDF.js-backed sibling — `read_pdf_content`,
`read_pdf_layout`, `convert_pdf_to_markdown`, `render_pdf_page` and the rest —
returned the same content regardless, PDF.js having no `/P` implementation at
all. Extending it uniformly would have meant refusing `read_pdf_bytes`,
`get_pdf_resource_uri` and `display_pdf`, which is refusing to show the user
their own document; no reader on the market does that. And it cannot bite in any
case: `/P` bit 10 (`accessibility`) is deprecated-and-required by ISO 32000-2,
and qpdf cannot even produce an R4 or R6 document that denies it, so on anything
encrypted with AES an owner who denies `extract` has granted extraction for
accessibility in the same breath. The full argument is in the module header;
`test/pdf-read-permission-consistency.test.js` pins the uniformity so a new read
tool cannot join the family with different behaviour.

**Size cap.** Encrypted inputs are capped at **16 MiB**, separate from and far
below the 250 MiB `PDF_MUTATION_MAX_FILE_BYTES`. Decryption costs roughly
`16 x input + 45 MB` of peak RSS, so 16 MiB keeps a full read inside the
1024 MiB the project already treats as too much. Oversized input gets a clear
size message rather than an out-of-memory kill.

**Do not raise the cap on the strength of worker isolation.** The hypothesis
that a terminated worker would reclaim the WebAssembly heap where in-process GC
could not does not survive measurement on macOS/arm64. After one 14.6 MiB
decrypt and a forced-GC settle, the in-process arrangement retains ~190 MB over
baseline and the worker arrangement retains ~260 MB: terminating the thread
returns *less* to the OS than collecting the module did, because the freed pages
stay mapped. Neither arrangement accumulates — eight consecutive near-cap
decrypts plateau at ~370 MB in-process and ~350 MB in workers rather than
summing — so a per-file cap is still sufficient and `extract_to_csv` still needs
no aggregate bound. What the cap is derived from is the *peak* of a single
decrypt, which isolation leaves essentially unchanged (~315 MB in a worker
versus ~333 MB in-process), so there is no measurement here that licenses a
larger number.

Measured against an AES-256 PDF produced with
`qpdf --encrypt --user-password=secret --owner-password=secret --bits=256`:

| Tool | PDF reader | Password support |
| --- | --- | --- |
| `read_pdf_layout` | PDF.js | Real. Succeeds; reports a `RAW_PAGE_GEOMETRY_UNAVAILABLE` gap because raw geometry comes from pdf-lib. |
| `convert_pdf_to_markdown` | PDF.js | Real. Same partial-coverage gap. |
| `get_pdf_info` | PDF.js | Real. Same partial-coverage gap. |
| `read_pdf_fields` | qpdf + pdf-lib | **Real.** Decrypts with the password; without one, reads only if `/P` allows `extract`. 16 MiB cap. |
| `fill_pdf` | qpdf + pdf-lib | **Real.** Decrypts, fills, and restores the document's own encryption. Needs `modifyforms`, or the owner password. 16 MiB cap. |
| `bulk_fill_from_csv` | qpdf + pdf-lib | **Real.** Same rule as `fill_pdf`; every output is re-protected. |
| `fill_with_profile` | qpdf + pdf-lib | **Real.** Same rule as `fill_pdf`. |
| `validate_pdf` | qpdf + pdf-lib | **Real.** Same rule and cap as `read_pdf_fields`. |
| `merge_pdfs`, `split_pdf`, `rotate_pdf_pages`, `reorder_pdf_pages`, `apply_page_plan` | qpdf + pdf-lib worker | **Real.** Need `modifyassembly`, or the owner password. `merge_pdfs` additionally refuses unless every source is protected identically. |
| `add_signature_field`, `apply_signature`, `prepare_signing_packet`, `apply_text`, `fill_flat_form` | qpdf + pdf-lib worker | **Real.** Need `modify` (they draw into the page content stream); `prepare_signing_packet` needs `modifyforms` as well. |
| `set_pdf_metadata` | qpdf + pdf-lib worker | **Real, rewrite only.** Needs `modify`. The default incremental save is refused for an encrypted file, because appended objects would need the document's own keys; `save_mode: "rewrite"` restores its protection like the other mutations. |
| `render_pdf_page`, `render_pdf_region` | PDF.js plus pdf-lib geometry | **Real, native renderer only.** Page geometry comes through the qpdf read path in memory (no password for an owner-locked file; a file that needs one is refused until the person enters it through `unlock_pdf`), so the render check after `detect_form_boxes` works on the same files. The canvas is checked first, so a host without it decrypts nothing and asks for no password. The macOS system renderer draws from a copy of the page on disk, so it refuses any file it finds encrypted (asking PDF.js, the renderer's own reader, and pdf-lib) before the copy is written: where only it is available (Claude Desktop on macOS), the render is refused with that reason (`PDF_RENDERER_UNAVAILABLE`). `detect_form_boxes` reports `render_check` (`available`, `unavailable_encrypted`, or `unavailable` where no renderer exists) and says when the check cannot be done. `read_pdf_content`'s page-1 image for a textless file goes through the same renderer, so it now works for owner-locked files too. |
| `get_page_analysis` | PDF.js plus pdf-lib geometry | None in practice. PDF.js uses the password, but the pdf-lib geometry load still fails. |
| `detect_signature_zones` | PDF.js plus pdf-lib geometry | None in practice. It degrades through `ignoreEncryption` and succeeds only on the committed header-malformed R4 oracle; a well-formed AES-128 or AES-256 file fails. |
| `compare_pdfs` | PDF.js plus pdf-lib geometry | None, and it now says so once. Any encrypted input is refused as `PDF_ENCRYPTED_COMPARISON_UNSUPPORTED`, naming which side, whatever the passwords and `include_visual` say. It used to answer three different ways: "requires its password", the pdf-lib limit, or `internal_validation_error` when `include_visual` was false. |
| `extract_to_csv` | qpdf + pdf-lib | **Partial.** No `password` parameter (one password cannot serve a list of documents), so it reads an encrypted document only when that document opens without a password and its `/P` allows `extract`. |
| `read_pdf_content`, `read_pdf_pages`, `search_pdf_text` | PDF.js | Owner-locked only. A file that opens without a password is read like any other (and `read_pdf_content`'s page-1 image for a textless file renders it, see the render row); no `password` parameter exists, so a file that needs one cannot be opened. |
| `inspect_pdf_accessibility` | pdf-lib | None, and it says so: it rejects a `password` argument outright. |

Pass the optional `password` parameter to `read_pdf_layout`,
`convert_pdf_to_markdown`, `get_pdf_info`, `read_pdf_fields`, and
`validate_pdf`. The tools that cannot decrypt say so and name the ones that can;
none of them tells a caller to make a decrypted copy. Adding decryption to the
**write** paths is a separate, harder problem: a write path must re-encrypt to
preserve the source's protection, which is exactly the capability the scope
rule above withholds. It remains an open decision, not a bug fix.

## XFA Forms

**pdf-lib cannot write XFA, so every mutation drops that layer.** What the loss
costs depends on the document, and the guard now distinguishes the two cases
instead of treating them alike.

- **Static XFA** keeps its values in the AcroForm. The current IRS W-9 is this
  shape. Filling it produces a correct document, so the mutation proceeds and
  the result carries `XFA_STATIC_NOTICE` saying the layer was removed. No flag
  is needed, and requiring one would break an ordinary job to prevent nothing.
- **Dynamic XFA** (`/NeedsRendering true`) builds its pages from that layer, so
  dropping it can leave a reader showing a placeholder. This is refused, and
  `force_xfa: true` is the acknowledgement that overrides it.
- **No XFA**: unchanged, `assertXfaMutationAllowed` returns null.

`detectXfaForm` scans raw bytes first, then Flate-compressed object streams,
because a document with a compressed cross-reference table keeps its catalog,
and therefore `/XFA`, where a byte scan cannot see it. That second pass is
bounded (8 MB inflated in total, 2 MB per stream) so it cannot be turned into a
decompression bomb. Before it existed the guard was blind to exactly the
documents it was written for, and `force_xfa` was unreachable for them: see
issue #200 and `test/xfa-compressed-catalog.test.js`.

The tool contract is pinned twice, so rewording a description fails two tests
until both are updated deliberately: `TOOL_CONTRACT_SHA256` in
`test/mcp-contract.test.js`, which wants a dated note, and the byte-for-byte
capture at `test/fixtures/eval/trajectories/tool-contracts.v3.json`, which is
regenerated with `node scripts/eval-capture-tool-contracts.mjs`.

## Rebuilt Outputs: Bookmarks, Page Labels, XMP

`merge_pdfs`, `split_pdf`, `reorder_pdf_pages` and `apply_page_plan` build a new document and copy pages into it, so anything that lives in the source catalog has to be carried deliberately. `server/outline-carry.js` carries the outline: each bookmark is retargeted to its copied page, a bookmark whose page is not in the output is dropped and its children promoted, and every drop is listed in the result's `outline` report and named in the reply text, so a bookmark is never lost silently. Named and GoTo destinations become explicit ones, and names are compared by their bytes as the spec requires; URI and named-navigation actions are kept; any other action (JavaScript, launch, remote go-to) keeps its title but not the action, and is counted. A cyclic or oversized outline is reported as not carried rather than guessed at. `server/page-label-carry.js` carries page labels. They are a numbering scheme, so `reorder_pdf_pages` and `apply_page_plan` keep them by position by default and the printed numbering stays sequential; when that gives a moved page a different label than it had, the result counts it (`page_labels_changed`) and the reply names an example. `page_labels: "follow_pages"` keeps each page's own label instead, for labels that name pages. Split parts keep the labels their pages had (an excerpt starting on a page labelled "2" starts at "2"), and a merged source keeps its own numbering, or the plain numbers it showed if it had none. A label tree that cannot be read is reported as `page_labels: "not_carried"` and named in the reply. Source XMP is not copied into any rebuilt output, by decision (`docs/METADATA_PROVENANCE.md`): it can carry claims, such as PDF/A conformance, that a rebuilt file does not meet. Regression guard: `test/outline-carry.test.js`, which reads the outputs back with PDF.js.

## Bounded Decoding

Decoded stream data is bounded in both libraries, with typed results rather than unbounded memory use. `server/decode-budget.js` caps pdf-lib's stream decoder (`DecodeStream.ensureBuffer`) and holds a per-call budget in `AsyncLocalStorage`: 128 MiB per stream and 384 MiB per call, plus 64M pixels per image and 256 MiB per single image allocation. Run each operation inside `withCallBudget`. Outside one, only the per-stream limit applies, so a long-running server never accumulates one budget. `server/pdfjs-bounded.js` loads the pinned `pdfjs-dist` 5.4.624 worker with a guard line added at seven decode growth points: `ensureBuffer`, the `DecompressionStream` chunk loop, JPEG frame and block buffers, the JBIG2 page bitmap, `PDFImage` once its size is settled, and `createMask`. Each hook must match the pinned source exactly once or loading fails closed; `test/bounded-decode.test.js` pins the version and the hook count, so a PDF.js upgrade has to re-place them deliberately. The patched worker must be registered before anything imports `pdfjs-dist`; `loadPdfjs` in `server/pdfjs-worker.js` does that, and every PDF.js operation runs in its own budget.

What the limits mean for each tool:

- **`get_pdf_info`, `compare_pdfs`:** metadata that cannot be decoded within the limit is reported as the coverage gap `METADATA_STREAM_UNBOUNDED`; the Info dictionary is kept.
- **`read_pdf_content`, `read_pdf_pages`:** a page whose text stops at the limit fails the call with `PDF_RESOURCE_LIMIT_EXCEEDED`. PDF.js skips a content stream it cannot decode and carries on, so `read_pdf_content` counts the limits each page's text reached rather than trusting an empty page, and never reports such a page as having no text. Its text-visibility measurement runs in a second budget, one per call and shared by every page, because PDF.js finishes image decodes in the background after the operator list resolves, where they would otherwise be charged to the next page; sharing it keeps that decoding bounded per call, so one `read_pdf_content` call can decode up to 384 MiB for its text and 384 MiB for the measurement. The other text reads do not apply this rule yet.
- **Images:** an image over the image limits is not drawn. `render_pdf_page` and `render_pdf_region` then report `images_skipped_at_limit` and say the render is incomplete. That field is present only when non-zero, so an ordinary render's observation is unchanged. `compare_pdfs` marks the visual channel partial with `VISUAL_IMAGES_SKIPPED_AT_LIMIT`. In Claude Desktop the native canvas is off, so on macOS pages are drawn by QuickLook in its own process instead (`renderer: "macos-quicklook"`): it draws every image, nothing is skipped, and nothing is reported.
- **Backstop:** `server/decode-memory-guard.js` covers memory the caps do not. A PDF.js subprocess runs a memory monitor thread (the frame protocol of `server/pdf-lib-rss-monitor.js`), and the parent stops the child past 900 MiB of growth or a 1,500 MiB ceiling (`worker_memory_limit`). A child whose monitor never reports is stopped too (`worker_memory_monitor_failed`). In Claude Desktop, PDF.js runs in process and the decoder caps are the defence.

The same module serves the hosted service.

## Incremental Updates and Document Metadata

`set_pdf_metadata` changes the title, author, subject and keywords. It edits the Info dictionary and the XMP packet together (`server/xmp-metadata.js`, which resolves the packet's namespace prefixes and refuses a property it would have to guess at, changing nothing), because most viewers prefer XMP and an Info-only edit leaves the old title showing. By default it saves through `server/incremental-update.js`, which appends the changed objects and a cross-reference section after the original bytes instead of rewriting the file: the original stays an exact prefix, so an existing signature keeps verifying, and the earlier values remain in the revision history (`save_mode: "rewrite"` drops it, and is refused for signed files). Changed objects are found by digest against a snapshot taken right after a load with `updateMetadata: false`; new objects are numbered above the original's `/Size`, because pdf-lib forgets the numbers of the object streams it parsed and would otherwise reuse one and hide the catalog. An encrypted source, a damaged startxref, and a certified (DocMDP) document are refused with their reason. `server/signature-state.js` tells signed `/Sig` fields (with a `/V` value) from empty ones and reads DocMDP and FieldMDP locks. Regression guard: `test/set-pdf-metadata.test.js`; the committed signed fixture is rebuilt with `node scripts/make-signed-form-fixture.mjs`.

`fill_pdf`, `fill_with_profile` and `bulk_fill_from_csv` use the same writer for a signed form: the fill is appended and the bytes the signature covers are not changed, and the result reports `save_mode: "incremental"` with `signatures_kept`. Refused before anything changes: DocMDP level 1, a field a signature's `/Lock` covers, a request to write a signature field (filling cannot sign), and an encrypted signed form. For an unsigned form, `fill_pdf` and `fill_with_profile` append too when the PDF is not encrypted and the fill sets only fields that are empty or already hold the requested value; the original bytes stay an exact prefix of the output. A fill that replaces or clears an existing value (unchecking a box counts) is rewritten instead, so the earlier value is not kept (see the rewrite paragraph below). The reply says why a fill was rewritten (`save_reason` in the worker result: `replaces_existing_values`, `encrypted`, `append_refused`). `bulk_fill_from_csv` still rewrites an unsigned template. A requested signature or push-button field is now a fill error rather than being reported as filled. Only a `/Sig` field with a `/V` value counts as a signature for `assertMayResave`, so an empty signature field no longer blocks `apply_text` and the other stamp tools. Regression guard: `test/signed-fill.test.js`.

A rewrite writes only the objects the saved document still uses: `savePdfDocumentSafely` regenerates field appearances, then calls `dropUnreferencedObjects` (`server/helpers.js`, shared with the hosted service) before the graph check and the save, so correcting a value removes the earlier value from the saved file. The graph check then compares only the null references the document still uses, which must be unchanged; unreferenced ones may only go away. Merged, split and reordered outputs are built from copied pages and never carried such objects. An appended update keeps the earlier revision by design, and the reply says so when a signed fill replaces a value. Regression guard: `test/rewrite-earlier-values.test.js`, which runs every mutation on a file whose history holds sentinel values and searches each output's raw bytes, inflated streams, every object pdf-lib parses, and a `qpdf --qdf` walk where qpdf is installed.

`add_signature_field` creates a real unsigned `/Sig` AcroForm field (a merged field and widget at the drawn box, `SigFlags` bit 1 set) as well as the visible box, so a signing application finds a field to sign; `field_name` names it, otherwise the first free `Signature`, `Signature2`... It is appended as an incremental update when the source is not encrypted, falling back to the old rewrite for a damaged cross-reference or an encrypted file (`save_mode` says which). `prepare_signing_packet` still draws boxes only, because its packets go to Lumin, which places its own fields. Regression guard: `test/signature-field.test.js`.

`apply_text` no longer writes its audit line into the document's Keywords: those are the document's own search terms, and every stamp used to change them. `record_audit_in_keywords: true` restores the old behaviour for a caller who wants it. Like `add_signature_field`, it is appended as an incremental update when the source is not encrypted. `apply_signature` still records its audit trail in Keywords, which is part of the human-intent record for signatures (see Signature Architecture). Regression guard: `test/apply-text-keywords.test.js`.

`fill_flat_form` fills a form that has no fillable fields: one call places text, dates and marks, each in its own box (the same top-left, MediaBox-relative points as `apply_text`), and writes once, appended as an incremental update when the source is not encrypted. The drawing lives in `server/flat-form.js` so the hosted service can share it. Every item is validated and laid out before anything is drawn, so a box off the page or outside its CropBox (where it would not show), text that does not fit even at 6 pt, a character the font lacks, or an invisible formatting character refuses the whole call with the item's index and writes nothing. Layout measures each word once and scales it; drawing still runs a full OpenType layout per line, so one call carries at most 60,000 characters of text in all (`FLAT_FORM_MAX_TOTAL_TEXT`; every text limit, the per-item one and the reported counts and previews count Unicode code points, so combining marks count), which keeps the slowest shape (unbroken random letters that wrap and shrink) a small part of the worker's 30 seconds. Text is set in Noto Sans 2.015 (`vendor/fonts/`, SIL OFL 1.1, listed in each SBOM), subset into the PDF, covering Latin Extended, Vietnamese, Greek and Cyrillic; it is the hinted build, because fontkit's subsetter drops most outlines from the unhinted one, and `ccmp` is off so a precomposed letter such as "ị" keeps its Unicode value. It is embedded with `@pdf-lib/fontkit`, whose `dist/fontkit.umd.js` also carries the code of 32 other package versions (30 packages). `vendor/fontkit-bundle/` ships the licence texts of `@pdf-lib/fontkit` and the packages bundled in it, in the MCPB and the share ZIP, derived in `bundle.provenance.json`; that record stays in the checkout and binds the bundle by SHA-256, and each bundled package is an SBOM component under `@pdf-lib/fontkit` (`scripts/fontkit-bundle.mjs`, guarded by `test/fontkit-bundle.test.js`). Text is left-aligned and vertically centred by default, kept 0.3 em (at least 2 pt, at most a tenth of a narrow box) from the box's left and right edges, which a detected table cell puts at the centre of its rules, sized at 70% of the box height up to 11 pt unless `font_size` says otherwise, and `fit` shrinks it (default), wraps it, or refuses overflow; `valign: "baseline"` sits it on a printed answer line, and `comb` centres one character per cell. Dates take an ISO value and a format; marks (tick, cross, fill, circle) are vector strokes. The result lists every item placed with the font size used (and the first 120 characters of its text, with a character count). Text stays inside its box, descenders and stacked marks included (fit is measured from the font's ascent and descent or the text's own glyphs, whichever reach further), except with `valign: "baseline"`, where a single line needs only its ascent plus the baseline's lift above the printed line, and its descenders may cross it. The worker writes its reply to stdout in a loop, since a pipe can take a write in parts. Consent follows the usual write rules: a new file asks nothing, replacing a distinct existing file asks the replace-or-rename question, and an in-place edit is the edit itself. Regression guards: `test/fill-flat-form.test.js`, `test/flat-form-layout.test.js` and `test/flat-form-font.test.js` (which checks every glyph keeps its outline once subset).

`detect_form_boxes` suggests candidate answer boxes on a flat form for `fill_flat_form`: ruled cells (closed, or open rows bounded by rules above and below), answer lines, comb rows (including rows painted as images, found by a raster pass over a render, and split into day, month and year where a narrower separator cell divides them; a separator shown only by shading is not seen, since the evidence carries no fill colour), checkbox squares and glyphs, underscore blanks and dotted answer lines, each with a label, a confidence and suggested fill settings (an amount, in a column whose heading names money and not a count, rate, period or description, or with its printed cents column, is suggested `align: "right"`). Several blanks (underscores or rows of dots) printed in one run of text each take only their own words ("Signature ____ Date ____" gives a signature and a date), or the words after them when the run opens with a blank and ends with words ("___ Yes ___ No"); a blank whose own words are only punctuation ("___/___/____") continues the blank before it, and a blank with no words of its own takes the nearest label. A signature asked for with its date ("Signature and date", "Date & signature", "Fecha y firma", "Llofnod a dyddiad") is a signature, the date of a signature ("Signature date", "Date of signature", "Date signed") is a date, plural signatures count, and any other label is typed by whichever keyword comes first. Tables are read as tables (`readTables` in `server/form-boxes.js`): a column header is not an answer and names the cells below it, and each table cell's label is its column and its row ("(d) Sales price / 2 Rents received"); a date header makes the cells dates and a Yes, No or "check" header makes them checkboxes, the row's wording never changes the kind; a table drawn without outer edges keeps its first and last columns, a header with no rule under its label holds the first row when the rows are marked, an amount and its printed cents column are one answer, and a narrow cell holding only a line number is left out; a line printed over several rows names each of them by its number and which row it is ("6, row 2"), counting on past a row that prints the number again, and a row without the number starts where the row that has it does. A row of cells drawn edge to edge across the page is not a border, and a leader from a question to its line number is not an answer line. Labels are then completed from the print around each box (`nameBoxes`), changing no other field of any box (kind and confidence included): a label ending in a line number or letter takes the question that number stands for, read from the number printed nearest the box (printed after the same number in the left margin, on the box's line or a few lines above when it wraps, or else the print running up to the number without a gap and stopping at another line's number, without bracketed instructions of four words or more), and a label that already has words keeps them unless the question carries them and adds to them; a number that names a part ("Part I", "Schedule A", "Add lines 28b and 28f"), or one in a column of line numbers where another sits nearer the box's line, is not built on; a caption above a box is read as its whole line, as far as it runs over the box, with its question number, and a caption beside it with its next line; only a line starting in lower case runs on from the line above; a date format hint ("DD MM YYYY") is named by the caption before it; an unlabelled comb continues the comb before it on its row or the row above when their cells are the same size, no print stands between them and that label has words, and keeps the confidence of an unlabelled box; an option checkbox keeps its option word (the eval's truth labels options that way, and an added question cost label precision); a column heading printed over several lines names its cells in full, stopping at its column letter or a line number above it, while its last line still decides their kind; and a joined label (row and column, or column and question) is shortened at its first part so the part that names the box survives. It reads each page in the orientation its text is upright; when that is the page's displayed orientation, each box suggests `rotate` (the page's /Rotate), and `fill_flat_form` then draws that item turned so it reads upright as displayed. Boxes are returned in MediaBox points; an encrypted file is decrypted in memory through the qpdf read path only to read page geometry (`detect_form_boxes` is a key of `ENCRYPTED_READ_OPERATIONS`), and a page whose geometry cannot be read returns no boxes rather than boxes at a guessed origin. `render_pdf_page` and `render_pdf_region` read encrypted files the same way through the native renderer, so the render check works on the files detection reads; where only the macOS system renderer is available they refuse a file it finds encrypted (it would need a copy on disk), and detection then reports `render_check: "unavailable_encrypted"` (or `unavailable` where no renderer exists) and says so. Pages without upright text (scans, sideways print) return no boxes and say which. It reads up to 4,096 printed boxes and 8,192 lines per page (`FORM_BOX_EVIDENCE_LIMITS`, more than layout extraction keeps; rules are searched by position and cells compared through a spatial index, so a page at those limits takes about two seconds, and one where every box also has a caption about four), and a page that prints more reports `evidence_truncated`. One call stops before a further page once it has spent 20 seconds or found 50,000 boxes (`FORM_BOX_CALL_LIMITS` in `server/form-boxes.js`), reports `stopped` and `last_page_read`, and says to call again with `first_page`; a page is never cut. Pages are read in their own units, so UserUnit does not change the size rules, and boxes are clipped to the page, with edges rounded inward so `fill_flat_form` takes every box. A date needs date evidence: a date word, a format hint ("mo., day, yr.") or a label that is only a part of a date; "day", "month" or "year" in a sentence are not enough. Confidence is the share of boxes from that kind of evidence that were real on the eleven tuning forms of `test/fixtures/eval/flat-forms`; it ranks boxes, and the held-out forms scored lower (recorded in that manifest). The eval scores kind and comb cells, counts boxes on pages with nothing to fill, scores how much of each hand-written label a matched box's label carries (`labelScore`) and how much of a matched box's label belongs to its hand-written label (`labelPrecisionScore`), and fails below its floors for each set (three forms held out after v0.18.2, among them two Schedule-style IRS forms, one with its lines in two columns and one with sidebar headings, measured once on the v0.18.2 detector unchanged; three forms from three issuers held out for the label work, bead 17j1, the clean measurement of that work; three fresh forms held out after the table work's review, the clean measurement of the table work; the original held-out four, general forms the table work mostly leaves unchanged; three held out for the table work and since seen in review; and the eleven tuning forms), and below each set's label and label-precision floors (label precision never below master 5149a8e6's). Every held-out set has now been measured and seen, the newest once on the v0.18.2 detector (bead x2tn), so the next detector round needs a new held-out set, frozen before any change. Measuring encrypted input through `unlock_pdf` is bead 5ryu. Regression guards: `test/form-boxes.test.js`, `test/detect-form-boxes.test.js`, `test/detect-form-boxes-pages.test.js`, `test/detect-form-boxes-limits.test.js`, `test/eval/flat-form-boxes.test.js`, `test/eval/flat-form-scoring.test.js`, `test/form-boxes-scale.test.js`.

`get_pdf_info` reads XMP through PDF.js's metadata iterator. It used to call a `getAll()` that PDF.js 5.4 does not have, so every document's XMP came back as an empty record with no gap. A catalog `/Metadata` stream that yields nothing is now reported as the metadata coverage reason `XMP_PARSE_UNAVAILABLE` rather than as a document without XMP. Regression guard: `test/get-pdf-info.test.js`.

## Human Confirmation (MCP Elicitation)

`server/elicitation.js` asks the person through MCP elicitation when the client declares the mode a question needs. The tools/call dispatcher (`callToolWithConsent` in `server/index.js`) asks before a tool runs, so nothing is written while a question is open. Three questions exist:

- **Password (URL mode).** `unlock_pdf`, and any tool whose PDF turns out to need a password, hand the client a link to the private local password page. The link carries a one-time launch code that the page trades for its session capability (`/claim` in `server/private-pdf-credentials.js`), so a link that reached a client log is dead once opened. The password is typed into that page and never passes through MCP. After the client answers, the server waits up to 100 seconds for the unlock (below Claude Code's 120-second point, where a call moves to the background), then retries the tool once.
- **Signature consent (form mode).** `apply_signature` shows the saved signature (its name and display name), the document's full path, page and placement; `prepare_signing_packet` shows the boxes it will add (with their types, and a warning when `allow_resign` would break existing signatures). Only an explicit yes proceeds. A signature yes is bound to the identity (path, size, SHA-256) of the document and of the saved signature record when they were shown, and a packet yes to its input document, so a document or signature that changed after the yes is not used. When the client can ask, a signature whose arguments, intent record, saved signature or document cannot be validated is refused at the question rather than left to the tool, so a clock edge or a parallel write cannot skip the question. Replacing a saved signature (`create_signature` with `overwrite`) asks too. This adds a person; it never replaces the `user_intent_statement` / `user_confirmed_at` record, which is still validated first.
- **Existing output (form mode).** Every write that would replace an existing PDF or Markdown file asks first, even when the agent supplied the file's identity itself (it can fetch one with `get_pdf_identity`). A tool's `output_path` naming a distinct existing file, and `fetch_pdf_from_url` with `overwrite: true`, ask whether to replace it or save under a free name (`name (2).pdf`); `bulk_fill_from_csv` and `split_pdf` ask once before replacing the files listed in `expected_output_identities`; `apply_signature` asks this after its signature question, since a yes to signing is not a yes to replacing. The only write that does not ask is a result saved over the one document the call edits (its declared `pdf_path` or `input_path`), which is the edit itself; `merge_pdfs` has no such document, so writing over one of its inputs asks. Only arguments the tool declares count. A replacement is bound to the identity (path, size, SHA-256) of the file the person was asked about, so a file that changed in between is refused, and the reply says what the person chose. An identity for a file that does not exist when the question would be asked is refused, so a file that appears a moment later is never replaced unasked. Without form-mode elicitation (no elicitation, or URL mode only), the identity stays the acknowledgement it always was. `save_profile` still overwrites a profile of the same name without asking, as before, and `extract_to_csv` refuses an existing `output_csv`. Names, labels and paths in a question are shown as quoted JSON strings, so a signer's display name or a file name cannot pose as the rest of the question.

Decline, cancel and timeout mean no: nothing is signed, replaced or unlocked (`SIGNATURE_NOT_CONFIRMED`, `SIGNING_PACKET_NOT_CONFIRMED`, `OUTPUT_REPLACEMENT_NOT_CONFIRMED`). A client that declares neither mode gets today's behaviour unchanged: the browser window for passwords, the intent fields alone for signatures, and a refusal for an existing output. Headless Claude Code (`claude -p`) and Agent SDK runs declare both modes but answer every question with cancel, so signatures and replacements fail closed there; a cancel refusal says so and names the fix. An operator opts in with an `Elicitation` hook or `onElicitation` (README `## Automation`, example `docs/examples/pdf-tools-elicitation.mjs`, guarded by `test/automation-elicitation-example.test.js`). Passwords are never automated.

How consent is enforced: before asking, `planCall` reads the arguments the way the tool will (its own normalizers, declared arguments only) and records what the call would do to files that exist now: the document and saved signature it would sign, each file it would replace with that file's identity, and the one document an in-place edit changes. Each question is built from that plan and its answer is bound to the plan's hash; after the answers the call is planned again and must hash the same. The approved plan then runs with the tool (`server/write-plan.js`), and the writers enforce it: the atomic output transaction (which saved-signature records also go through) and the Markdown commit refuse any replacement the plan does not name with that exact identity, and `apply_signature` and `prepare_signing_packet` refuse document or signature bytes other than the ones confirmed. A planning mistake therefore refuses rather than writes. Once a form call has started, those plan-checking writers refuse when they find no approved plan (writes to PDF Tools' private state, such as profiles, OCR jobs and new folders, do not consult the plan), and a client that declared form mode but then cannot ask a question is refused rather than run without the answer. Those writers must stay the only way to disk, and `test/no-direct-fs-writes.test.js` catches direct fs calls that would bypass them. It parses every module the server can load (each `.js` in `server/` and every local module they import or start, such as `scripts/verified-extraction-workspace.mjs` and the vendored qpdf runtime, in the repository and the share mirror) and fails on any fs call that can write, rename, copy, remove, truncate, link or change permissions, ownership or times (and `open`, or a read method given a write flag, with anything but a read flag built from literals or `fs.constants`) unless it is listed with its reason: as a plan writer, as PDF Tools' private state (profiles, signatures, backups, verified-extraction workspaces, OCR jobs, Lumin operations, one-operation temporary directories), as the empty output folders a cancelled bulk-fill task created itself, or as the qpdf runtime's in-memory filesystem. A new site fails until it is routed through a plan writer or listed. The scanner follows fs as a value, and any use of it that it cannot classify (fs or a write method passed on, stored, spread, re-exported or reached by a computed name, `.call`/`.apply`/`.bind`, a dynamic import or require of a module named at run time, a computed member of `process`, `process.binding`, `process.getBuiltinModule`, `eval`, `Function`, other fs libraries) fails unless it is listed with a reason; fs handed to an imported function counts only when the function that module exports under that name takes it as `fsOps` or `fileSystem`. It catches direct fs calls and does not prove that nothing else can write: builtins other than fs that can write a file (`process.report`, `v8.writeHeapSnapshot`, `node:sqlite`), code run from a string in a worker or child process, FileHandle metadata methods reached other than by name, CommonJS `module.require`, native addons and third-party packages in `node_modules` are outside it. `create_signature` takes `overwrite` only as a real boolean. An output transaction whose outcome cannot be established exactly never blocks later writes to its folder, and neither does a directory lock left by a lock step that failed: a lock this module published and no longer holds, or its folder emptied and left behind, is reclaimed by the next write in the same process, and an empty lock folder from any process is reclaimed once it has stayed empty for 10 seconds, by its modification time or by how long this process has seen it unchanged (until then it reads as a release in progress). A lock a running writer holds, or one naming another live process or thread, is never taken: a stale lock is moved aside only while it still has the owner record it was judged by (or is still empty), it is checked again once aside, and a newer lock the move caught (ext4 gives the next folder the same inode) is put back. A release whose emptied folder another writer already reclaimed counts as done. Examples: another program wrote the target after the original was moved into rollback protection, or an output's permissions changed after a crash. Recovery resolves each file of a transaction on its own and puts back every one it can. A staged file that is the output itself (same device and inode) counts as the transaction's own even when its permissions changed. The writer, and the recovery that runs before a PDF edit, set aside only the files they cannot resolve. They remove the transaction's own staged file. Before the write committed, they put an original back when its name is free and the rollback verifies, and report that they did. Once it committed, they never put an old version back: they report where it is kept. Otherwise they leave the target and the rollback as found. The journal is renamed to `.pdf-tools-<token>-unresolved.json`. A write that sets files aside fails with `ATOMIC_OUTPUT_SET_ASIDE`, naming each file and where its previous version is kept. A later call that sets aside an earlier write's files adds the same note to its result. Every writer error says whether the outputs committed (`error.committed`), and that follows the journal on disk: once the committed journal is in place, the outputs count as committed whatever fails after it (a check, a sync, cleanup or releasing the lock), and the error never promises an undo. `create_signature` reports a save exactly when they committed. `recoverPdfOutputTransactions` called without `setAsideUnresolved: true` still reports the conflict. Regression guard: `test/consent-plan-property.test.js`, a seeded property test that fuzzes argument encodings (1, "true", "yes", objects, undeclared keys, identities for the wrong file or for bytes an agent predicted), answers and files swapped while a question is open, and asserts that no file that existed before a call changes unless an accepted question named it or it is the document an in-place edit changes, and that nothing is signed or prepared without an accepted confirmation.

On the 2026-07-28 revision a question is a multi-round-trip `input_required` result. The `requestState` is HMAC-bound to this process, the tool, its exact arguments and the pending question, so an answer cannot be replayed onto other arguments or a question that was never asked. Each state carries its answers once: a client that resends a finished round is asked again. On the 2025 revision the server sends `elicitation/create` and waits (10 minutes, then cancel); once a question may have reached the client, any failure (a client error, or an answer that does not fit the form) counts as cancel. Which revision a request belongs to is the session's, as the SDK pinned it when it built the server: a 2025 session reads what its `initialize` declared and ignores any capabilities key a single request carries, and a 2026-07-28 request reads its own envelope. The server logs the client's declared capability keys once to stderr (`[PDF Tools] Client capabilities: era=... elicitation=... tasks=...`), never parameters, paths or secrets. Regression guards: `test/elicitation-consent.test.js` (end to end, both eras) and `test/elicitation-session.test.js`.

## Background Tasks (MCP Tasks)

`server/tasks.js` implements the `io.modelcontextprotocol/tasks` extension (revision 2026-07-28; advertised in `server/discover`, with `tasks/get`, `tasks/cancel` and `tasks/update`, which answer -32021 to a request that does not declare the extension). Only `bulk_fill_from_csv`, `convert_pdf_to_markdown`, `propose_pdf_ocr` and `resume_pdf_ocr_job` can become tasks, and only for a request that declares the extension on a session pinned to the 2026-07-28 revision; the 2025-11-25 core `tasks` capability does not count. Such a call first runs for a 1.5-second grace period: if it has finished, the result comes back directly as before; if not, the client gets a task to poll. One task runs in the background at a time, and a second long call meanwhile runs synchronously, so a background task never takes the last isolated pdf-lib slot from the client's next call. Inside an Electron host, where pdf-lib has a single slot, bulk fill never becomes a task. A call turned away for want of a worker slot (pdf-lib's mutation slots, or the one PDF.js slot and its queue) is told PDF Tools is finishing a background task, not that its PDF is too large, when another task uses that same pool: bulk fill holds pdf-lib and Markdown holds PDF.js, while the OCR tools render in their own helper and hold neither. Only the explanation changes; the tool's own fields and error code stay. `server/slot-refusals.js` records the refusal for each call, because several read tools turn it into their own typed result. A call is never told this about its own task.

A task reports what it is doing in `statusMessage` (rows being filled, pages being read, the OCR page in progress) and keeps its result for an hour after it ends (`ttlMs` is open while it runs); past 256 stored tasks the oldest finished results go first. The person's replace-or-rename choice from elicitation is kept in a result that arrives through `tasks/get`. A failed task returns a generic JSON-RPC error, never internal details. Cancellation is cooperative: `tasks/cancel` aborts the task's signal. Bulk fill stops its isolated worker if the commit has not started and removes the output folders it created (only those: each, and the existing folder they hang from, is identified by device, inode, birth time and real path when created, and a folder is removed only while that whole chain is unchanged and it is still an empty directory inside the allowed folders; an empty folder that another program deleted and recreated at the same path within the same tick of the file system's clock can reuse the inode and birth time, and cannot be told apart (on a file system that reports no birth time, a recreation at any later time that reuses the inode cannot either); any it leaves is named in the cancelled status); Markdown checks the signal after reading, with or without an output file, and again before it writes; in both, a cancelled task writes nothing and reports `cancelled`, and a cancel that arrives after the commit started cannot unwrite the outputs, so the task reports `completed` with its real result and says the cancel came too late to stop it. Resumable OCR stops between pages and keeps its checkpointed pages, reporting `cancelled` only when no page was saved in that call, and, when it skipped pages for the cancel, saying it stopped there and kept the pages it saved; a call that finished or failed its pages keeps the late-cancel status. `propose_pdf_ocr` runs to the end once started. Regression guard: `test/tasks.test.js`.

## Development Commands

### Build and Package
```bash
# Install dependencies
npm install

# Run MCP server locally (for testing with Claude Desktop or Cursor)
node server/index.js

# Build and inspect a platform-complete MCPB for Claude Desktop
npm run build:mcpb

# Create shareable package for Cursor
node package-for-friend.js
```

### Testing
Run focused Vitest checks with `npm test -- <paths>`. Run
`npm run test:node-native` for the explicit platform partition of native
Node suites, and use the unfiltered `npm run test:all` aggregate for release
qualification. Then perform manual host runs against `example-fw9.pdf`:
1. `list_pdfs` against a local directory
2. `read_pdf_fields` on example-fw9.pdf
3. `fill_pdf` with test data
4. Profile flow: `save_profile`, `load_profile`, `fill_with_profile`
5. `bulk_fill_from_csv` with a two-row CSV (include a comma in one value)
6. `extract_to_csv` on two PDFs
7. `validate_pdf` on a partially filled form
8. `read_pdf_content` on a text-layer PDF and a textless scanned PDF, confirming the page-1 image fallback boundary

## Core Available Tools (selected; 3 app-only)

1. **display_pdf** - Interactive PDF viewer with search, navigation, zoom, and form field sidebar
2. **list_pdfs** - Lists PDF files in a directory
3. **read_pdf_fields** - Extracts form field information (opens viewer with form sidebar)
4. **fill_pdf** - Fills a PDF form with data
5. **bulk_fill_from_csv** - Fill multiple PDFs from CSV
6. **save_profile** - Save form data as reusable profile
7. **load_profile** - Load a saved profile
8. **list_profiles** - List all saved profiles
9. **fill_with_profile** - Fill PDF using saved profile
10. **extract_to_csv** - Extract data from PDFs to CSV
11. **validate_pdf** - Check for missing required fields
12. **read_pdf_content** - Read the PDF.js text layer; if the selected extraction contains no text, it may return a rendered page-1 image for host/model vision
13. **read_pdf_layout** - Extract bounded local text geometry and conservative reading order without OCR or table inference
14. **convert_pdf_to_markdown** - Convert a bounded supported text-layer range to deterministic Markdown with explicit coverage gaps, including evidence-backed tables and source-validated external http or https links
15. **get_pdf_resource_uri** - Get resource URI for a PDF file
16. **read_pdf_bytes** - (app-only) Chunked byte streaming for the interactive viewer
17. **merge_pdfs** - Merge multiple PDFs into a single document
18. **split_pdf** - Split a PDF by page ranges or at regular intervals
19. **rotate_pdf_pages** - Rotate pages by 90, 180, or 270 degrees
20. **reorder_pdf_pages** - Rearrange the pages of a PDF into a new order
20a. **set_pdf_metadata** - Change title, author, subject or keywords in Info and XMP together, appended as an incremental update by default
21. **get_pdf_info** - Get source-bound page geometry, bounded metadata, form widgets, and inert ordinary annotations with explicit coverage
22. **inspect_pdf_accessibility** - Inspect exactly eight shallow catalog-level accessibility signals with source binding, bounded abstention, and required human review
23. **compare_pdfs** - Compare two immutable PDFs across semantic, text, structure, form, annotation, metadata, and visual channels with source-bound evidence
24. **apply_page_plan** - Reorder, rotate, and delete pages in one pass (saves as new file)
25. **get_page_analysis** - Analyze pages for blank detection, orientation, text content, images
26. **fetch_pdf_from_url** - Download a PDF to an allowed local folder under the destination, redirect, time, and byte policies
27. **create_signature** - Save a reusable typed or image signature
28. **list_signatures** - List saved signatures
29. **add_signature_field** - Add an unsigned /Sig form field with a visible "Sign here" box, appended incrementally (does NOT sign)
30. **apply_signature** - Stamp a saved signature at a location (requires explicit human intent; see Signature Architecture below)
31. **prepare_signing_packet** - Fill form + add sign-here boxes in one pass
32. **detect_signature_zones** - Locate signature, initials, printed-name, and date zones with coordinates. Use apply_signature for signatures and initials, and apply_text for names and dates.
32a. **fill_flat_form** - Fill a flat form (no fillable fields) in one write: text, dates, and tick, cross, fill or circle marks, each in its own box, with size, fit and alignment control
32b. **detect_form_boxes** - Suggest candidate answer boxes on a flat form (ruled boxes, answer lines, comb cells, checkboxes) with labels, a per-box confidence and suggested fill settings, in fill_flat_form's coordinates; check them against a render before filling
33. **get_allowed_directories** - Report the folders this server may reach, which configuration layer supplied them, and where the stored config file lives. Read-only; it cannot change the boundary.
34. **create_extraction_workspace** - Create a private exact PDF-and-schema-bound extraction workspace
35. **read_extraction_workspace** - Page through returned chunks, pending leaves, proposals, results, or events
36. **read_extraction_chunk** - Rebuild one returned chunk from fresh PDF bytes
37. **submit_extraction_proposal** - Retain one explicitly unverified cited leaf proposal
38. **verify_extraction_proposal** - Replay citations deterministically and retain the typed result without a model inside PDF Tools
39. **open_pdf_workspace** - (app-only) Open the empty task-selection screen without reading a PDF or scanning folders
40. **import_host_pdf** - (app-only) Import at most 16 MiB of exact unencrypted PDF bytes into the already-permitted private plugin workspace as a new local copy; never accepts a path or widens folder access

41. **verify_extraction_batch** - Replay up to 32 proposals against one parent and retain ordered statuses in one atomic generation
42. **review_extraction_workspace** - Open bounded source-linked evidence, coverage, and correction history without approving values

### Current Extraction Boundary

The local runtime does not bundle an OCR engine. `read_pdf_content` reads the
PDF.js text layer. Only when the entire selected extraction contains no text may
it return a rendered image of page 1 for a vision-capable host or model to
inspect. `render_pdf_page` and `render_pdf_region` perform local rasterization;
they do not produce recognized text. Mixed text/raster documents still include
later raster pages whose scanned content no broad text read recognizes; the
routing metadata identifies those pages without recognizing their text, so
they are no longer silent: `read_pdf_content` reports
`read_pages_without_text` (scoped to pages actually read),
`get_page_analysis` reports a `classification` rollup with typed
`pages_needing_vision` reasons and an explicit `pages_not_analyzed` scope,
and `convert_pdf_to_markdown` embeds the same routing metadata. All of
these surfaces report statuses and typed reasons, never numeric confidence,
with failed measurements surfacing as unavailable rather than fabricated
zeros.

`get_pdf_info` binds every observation to the race-aware source SHA-256 and
keeps page, metadata, form-widget, and ordinary-annotation coverage separate.
Annotation URLs, destinations, and actions are never opened. Render results
report the source identity, page geometry, coordinate spaces, renderer policy,
PNG digest, and native raw-pixel digest availability.

`inspect_pdf_accessibility` reads an unencrypted PDF without editing it and
reports exactly eight shallow catalog-level signals as observed, missing, or
unavailable. Machine validation remains `not_run`, human review is required,
and PDF/UA, WCAG, certification, legal, and document-accessibility conclusions
remain `not_established`.

`render_pdf_region` uses top-left PDF.js viewport points after CropBox,
rotation, and UserUnit. Do not pass MediaBox-relative signature-zone or signing
coordinates to it. The macOS Quick Look fallback renders whole pages and
regions in that same PDF.js view, including nonzero origins, rotated CropBoxes,
and UserUnit scaling, while reporting raw pixels unavailable.

`compare_pdfs` reads both inputs through immutable source descriptors, refuses
documents over 20 pages instead of comparing prefixes, refuses an encrypted
input outright — pdf-lib supplies its raw page geometry and its page renderer,
and cannot decrypt, so no password helps — and reports typed coverage for
semantic, text, structure, form-field, annotation, metadata, and visual
channels. Its coverage vocabulary is derived from the document-observation
vocabulary in `server/pdf-observations.js` rather than restated, because a
reason present in one and missing from the other used to surface as
`internal_validation_error`. Ambiguous repeated pages remain unresolved. The default mode
may suppress reversible metadata or visual noise, while forensic mode reports
it; neither mode claims that no reported changes proves document equivalence.

`convert_pdf_to_markdown` consumes the bounded source-validated layout IR
(v1.3.0, which carries CTM-tracked ruled-rectangle evidence, text-integrity
character-class signals, and operator counts, all independently replayed
against a second parse). It reconstructs a table from recurring column
geometry, or from clean ruled-rectangle grid evidence when every rect aligns
to exactly one cell, every text item lands in exactly one cell, and the first
row carries header evidence (typographic or a non-recurring first-row band);
it may also use a complete closed grid of bounded axis-aligned solid-mask
rectangles when every text item fits exactly one cell and independent caption
and header evidence are present;
overlapping grids, body-row bands, aligned partial dividers that evidence
merged or spanning cells, ambiguous assignments, and line-segment-only rulings
all abandon with typed gaps
(`TABLE_TOPOLOGY_UNKNOWN`, `TABLE_RULING_UNSUPPORTED`). A text layer that is
present but suspect (replacement-character, private-use, or C1-control
density) is flagged with `TEXT_INTEGRITY_SUSPECT` and routed to vision while
the extracted text is still emitted verbatim. An opt-in `compact` mode applies
three declared, counted normalizations (dot-leader collapse, isolated
page-number removal, spaced-hyphen joining) with tables and link lines exempt;
default output is byte-identical to non-compact behavior. Links are emitted
only for a source-validated external http or https annotation target that maps
to exactly one contiguous run of text on one line; internal destinations,
actions, other URL schemes, and ambiguous labels stay escaped text. It does
not reconstruct general equations or fraction bars, but may restore
a missing space after a separate `log` source item only in a short, tightly
bounded math run with same-baseline variable evidence plus an independent
local math-layout clue. A glyph run the source painted smaller and displaced
from the baseline of the text it is attached to is written as Unicode
superscript characters when it was raised and Unicode subscript characters when
it was lowered, and only when every character of the run has a real form in
that direction; this records how the page is set, does not distinguish an
exponent from a footnote reference, and does not assert that a lowered digit is
an index. Unicode has no subscript capitals and only some lowercase letters, so
many lowered runs stay flat on coverage alone, and a script the source set
without a font change and without leaving any of its base's advance unused is
reported by the text layer as part of that base run and stays flat too. A small version-pinned registry may recover a legacy
Computer Modern Type-3 character only after exact official-metric, glyph
program, and operator/text sequence checks. It does
not run OCR or use an external model. Unsupported visual or structural content
is reported as typed partial coverage rather than silently represented as
complete Markdown.

PDF Tools performs filesystem operations and rasterization locally and does not
upload files to a separate PDF service. Content returned through MCP can be
processed by the selected host or model under that provider's data terms. A
separately installed engine can be explicitly configured for optional local OCR
adapters and resumable proposal jobs. These produce unverified proposals and do
not change ordinary text reads; see [Optional local OCR](docs/LOCAL_OCR.md).

## Signature Architecture (v0.8.0)

The signature tools implement a **two-tier model** agreed with Max Ferguson on 2026-04-09:

- **Tier 1 (this repo, local, free)**: Visible stamp via pdf-lib. `apply_signature` stamps a saved signature + writes an audit trail to PDF metadata. NOT legally-binding. NOT cryptographic.
- **Tier 2 (optional Lumin API handoff)**: The six `*_lumin_*` workflow tools connect a public PKCE client, preview an exact prepared packet, send one confirmed request without automatic retry, poll status, and download a completed artifact. The PDF and listed recipient details leave the device only at the confirmed send step. Lumin, not PDF Tools, provides the remote signing service and its completion certificate.

**Human-intent constraint** (critical): `apply_signature` requires `user_intent_statement` + `user_confirmed_at` (ISO-8601, within last 24h). This is a legal requirement per Max: *"there's gotta be intent. Having the agent just kind of go and stamp signatures on a document without someone telling it to is not really allowed."* Agents MUST obtain these from the user and never fabricate. The validation enforces length/recency sanity checks; the intent is stored in PDF Keywords metadata for audit.

**Coordinate system**: All signature tools use **top-left origin** (x from left, y from top) in PDF points (72pt = 1 inch). Internally converted to pdf-lib's bottom-left — agents/users never need to think about it.

**Agent-safe vs human-gated split**:
- Agent-safe (no intent check): `create_signature`, `list_signatures`, `add_signature_field`, `prepare_signing_packet`
- Human-gated (requires intent): `apply_signature` and `send_lumin_request`. The
  Lumin send tool validates exact recent confirmation values, but the host and
  agent remain responsible for passing only values the user actually supplied.

## Code Standards

### Coding Style
- 2-space indentation
- `const`/`let` semantics (no `var`)
- Double-quoted strings
- Tool names are snake_case (`list_pdfs`, `fill_pdf`)

### Helper Functions
Reuse existing helpers in `server/index.js`:
- `resolvePath` - Resolve file paths safely
- `fillPdfFields` - Core PDF filling logic
- Profile utilities for save/load operations

### Error Handling
- Provide clear, actionable error messages
- Handle password-protected PDFs gracefully, and never tell a caller to supply a
  password on a path that cannot use one (see `## Password Support`)
- Guide users to correct tools (e.g., "use 'read_pdf_fields' to see available fields")

### Security
- Never log or expose passwords
- Validate file paths to prevent directory traversal
- Use secure defaults for all operations
- Never hard-code personal paths; use `resolvePath` and default directories

## Common Issues & Solutions

### Module not found errors
Ensure ESM syntax is used throughout (`import`/`export`). Check that `package.json` has `"type": "module"`.

### Password-protected PDF errors
Most tools now accept a usable `password`: the PDF.js readers, the three
qpdf-backed read tools, and every mutation tool. Check the table in "Password
Support" above before assuming a tool cannot decrypt — a few still cannot,
because they load page geometry through pdf-lib. If a write is refused with a
named `/P` permission, that is deliberate: supply the owner password, which is
the credential that authorises overriding the document's own restrictions. The
regression guards are `test/encrypted-pdf-password-truth.test.js` and
`test/qpdf-reprotect-write-paths.test.js`.

### MCPB not loading in Claude Desktop
1. Ensure `npm run build:mcpb` and the platform's `npm run smoke:mcpb -- pdf-toolkit-mcp.mcpb` completed successfully
2. Check Claude Desktop logs for errors
3. Verify `manifest.mcpb.json` is valid JSON

### CSV parsing issues
Ensure CSV values with commas are properly quoted. Test with a value containing a comma before publishing.

## Versioning

When releasing, update versions in all places:
- `package.json`
- `manifest.json`
- `manifest.mcpb.json`

Keep versions aligned. See `docs/RELEASE.md` for the full checklist.

## Upstream Dependencies

- MCP spec and org: https://github.com/modelcontextprotocol
- MCPB CLI: https://github.com/modelcontextprotocol/mcpb
- SDK package: `@modelcontextprotocol/sdk`

Watch the MCPB repo for releases and breaking changes.

### pdfjs-dist — PINNED VERSION, DO NOT UPGRADE WITHOUT TESTING

**`pdfjs-dist` is pinned to `5.4.624` (exact, no caret).** Do not upgrade.

The interactive PDF viewer (`display_pdf`) runs inside Claude Desktop's Electron sandbox, which ships an older Chromium. Newer pdfjs-dist versions (5.5+) use ES2025 APIs like `Map.prototype.getOrInsertComputed` (Chrome 134+) that crash the viewer with `TypeError: this[#t].getOrInsertComputed is not a function`. The server-side Node.js code works fine — only the viewer breaks, making the regression invisible until you test in Claude Desktop.

**If upgrading pdfjs-dist:**
1. Grep the new version for ES2025+ APIs: `grep -r "getOrInsertComputed\|sumPrecise" node_modules/pdfjs-dist/build/`
2. Rebuild the UI: `npm run build:ui`
3. Run `npm run build:mcpb` and install the artifact in Claude Desktop
4. Test `display_pdf` on at least one PDF — confirm pages render without errors
5. Check Claude Desktop logs: `~/Library/Logs/Claude/claude.ai-web.log` for `[viewer] Render error`

## Commit & Pull Request Guidelines

### Commit Style
- Use imperative subject style (e.g., "Update index.html to improve structure")
- Group related changes together
- Note version bumps explicitly in commit messages

### Pull Requests
- Include summary of affected tools
- Provide manual test evidence
- Link related issues if applicable
- Only include screenshots when UI assets change

### Artifacts
- Regenerate artifacts (`pdf-toolkit-mcp.zip`, `.mcpb`) in separate commits
- Or attach them to releases rather than merging binaries directly
- Keep version numbers aligned across `package.json`, `manifest.json`, and the share bundle

### Before Committing
- Scrub PDFs or CSVs of personal data before committing
- Use local-only credentials files when testing protected documents
- Never commit sensitive test data

## Contributing

1. Read `docs/MAINTAINERS.md` for architecture details
2. Follow `docs/RELEASE.md` before publishing
3. Use GitHub Issues for bugs and feature requests
4. Include manual test evidence in PRs

## Project Links

- **Repository**: https://github.com/Open-Document-Alliance/PDF-Tools
- **Issues**: https://github.com/Open-Document-Alliance/PDF-Tools/issues
