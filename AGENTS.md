# Repository Guidelines

## Active Kepano / Shannon Work

Before continuing the current extraction-improvement tranche, read
`docs/handoffs/KEPANO_SHANNON.md`. The crucial starting fact is that Kepano's
example is Shannon's *A Mathematical Theory of Communication* PDF; it is not a
separate example to locate.

## Project Structure & Module Organization
- `server/index.js`: Node MCP server exposing PDF tools shared by Claude Desktop and Cursor. Keep tool definitions and helper utilities here; prefer incremental updates over rewrites.
- `pdf-toolkit-mcp-share/`: Packaged variant used by `package-for-friend.js`; mirror changes from `server/index.js` when APIs evolve.
- `manifest.json` and `index.html`: Claude Desktop extension metadata and UI stub. Update versions alongside `package.json`.
- `example-fw9.pdf`: Sample form for smoke tests. Keep anonymized assets only.

### Tools currently shipped
This is the complete registered set, not a selection.

- `unlock_pdf`, `get_pdf_unlock_status`, `lock_pdf`.
- `display_pdf`, `list_pdfs`, `read_pdf_fields`, `fill_pdf`, `set_pdf_metadata`, `bulk_fill_from_csv`, `save_profile`, `load_profile`, `list_profiles`, `fill_with_profile`, `extract_to_csv`, `validate_pdf`, `read_pdf_content`, `read_pdf_pages`, `read_pdf_layout`, `search_pdf_text`, `convert_pdf_to_markdown`, `verify_table_proposal`, `get_pdf_identity`, `get_pdf_info`, `get_page_analysis`, `inspect_pdf_accessibility`, `compare_pdfs`, `render_pdf_page`, `render_pdf_region`, `fetch_pdf_from_url`, `merge_pdfs`, `split_pdf`, `rotate_pdf_pages`, `reorder_pdf_pages`, `apply_page_plan`, `create_signature`, `list_signatures`, `load_signature`, `detect_signature_zones`, `add_signature_field`, `prepare_signing_packet`, `apply_signature`, `apply_text`, `fill_flat_form`, `detect_form_boxes`, `start_lumin_authorization`, `finish_lumin_authorization`, `prepare_lumin_request`, `send_lumin_request`, `check_lumin_status`, `download_lumin_artifact`, `get_active_document`, `set_active_document`, `get_allowed_directories`, `get_pdf_resource_uri`, `create_extraction_workspace`, `inspect_extraction_state`, `read_extraction_workspace`, `read_extraction_chunk`, `submit_extraction_proposal`, `verify_extraction_proposal`, `verify_extraction_batch`, `review_extraction_workspace`, `delete_extraction_workspace`, `reveal_in_finder`, `read_pdf_bytes` (app-only), `open_pdf_workspace` (app-only), `import_host_pdf` (app-only).

`open_pdf_workspace` opens an empty task-selection screen through optional
global/thread MCP App entrypoints. It reads no PDF, scans no folder and performs
no document mutation or send. Its registration is not proof of native host-file
import/save-back or acceptance in the OpenAI directory.

`import_host_pdf` accepts at most 16 MiB of app-supplied canonical base64 PDF
bytes, not a host URI or local path. It publishes a new exact local copy only
in the already-permitted private plugin workspace, never overwrites a file or
widens explicit folder configuration, and returns source-bound viewer metadata.
Host save-back, encrypted import and installed-host qualification are not
established by this registration.

`get_pdf_info` returns bounded source-bound observations. Widget annotations
belong to form fields; ordinary annotations remain separate and their targets
are returned only as inert values. Render tools bind PNG and, when native
canvas is available, raw RGBA digests to the exact source SHA-256.
Render-region inputs are top-left PDF.js viewport points after CropBox,
rotation, and UserUnit, not MediaBox-relative signing coordinates. The macOS
system renderer uses the same view mapping for whole pages and regions and
reports raw pixels unavailable.

`inspect_pdf_accessibility` performs a bounded, local, read-only review of
exactly eight shallow catalog-level signals in an unencrypted PDF. It binds
observations to the source SHA-256, distinguishes missing from unavailable
signals, and always requires human review. It does not establish PDF/UA,
WCAG, certification, legal, or document-accessibility conclusions.

`compare_pdfs` performs a bounded, local, read-only whole-document comparison
of two PDFs with at most 20 pages each. It binds observations and evidence to
both immutable source envelopes, keeps seven coverage channels separate,
preserves ambiguous page matches, and emits reversible default-material or
forensic presentation decisions. A successful result is a detected-change
set, never a document-equivalence claim.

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

## Build, Test, and Development Commands
- `npm install`: install dependencies with Node.js 20.19+ or 22.12+; this is
  the contributor build/test floor imposed by Vite, not a claim about the
  Node runtime embedded by a desktop host.
- `node server/index.js`: run the MCP server over stdio for local hosts (Cursor, Claude) and watch stderr for diagnostics.
- `node package-for-friend.js`: regenerate `pdf-toolkit-mcp.zip`; requires the `zip` CLI and ensures shareable installers stay current.
- `npm run build:mcpb`: build the UI, create a clean production bundle with the locked macOS/Windows native canvas packages, and verify the `.mcpb` contents.
- `npm run smoke:mcpb -- pdf-toolkit-mcp.mcpb`: start the extracted artifact and require tool discovery plus native page rendering on each release platform.
- `npm test`: run the Vitest partition only.
- `npm run test:node-native`: run the explicit platform partition of Node
  native-test suites.
- `npm run test:all`: run the unfiltered Vitest and native partitions; use
  this aggregate gate for release qualification.

## Coding Style & Naming Conventions
- Use 2-space indentation, `const`/`let` semantics, and double-quoted strings to match `server/index.js` and shipped bundles.
- Favor composable helpers over inlined logic; reuse `resolvePath`, `fillPdfFields`, and profile utilities instead of duplicating them.
- Tool names stay snake_case (`list_pdfs`, `fill_pdf`); new tools should follow that pattern and return structured text blocks.

## Testing Guidelines
- Run the narrowest relevant automated tests first, then `npm run test:all`
  for release qualification. Automated stdio evidence does not replace manual
  host runs against `example-fw9.pdf`; exercise `list_pdfs`,
  `read_pdf_fields`, `fill_pdf`, and one profile flow.
- Validate CSV workflows with a two-row fixture before publishing; include a value with a comma to catch CSV parsing regressions.
- Smoke-test new tools: `extract_to_csv` on two PDFs, `validate_pdf` on a partially filled form, `read_pdf_content` on a text-layer PDF and a textless scanned PDF to verify its page-1 image fallback, and `get_pdf_resource_uri` with a local file path.
- Exercise `compare_pdfs` with the seven deterministic synthetic roles
  (semantic, text, structure, form, annotation, metadata, and visual), plus an
  identical/noise control and an inserted-page ambiguity case.

## Commit & Pull Request Guidelines
- Follow the existing imperative subject style (`Update index.html to improve structure`). Group related changes and note version bumps explicitly.
- Include PR context: summary of affected tools, manual test evidence, linked issue if applicable, and screenshots only when UI assets change.
- Regenerate artifacts (`pdf-toolkit-mcp.zip`, `.mcpb`) in separate commits or attach them to releases rather than merging binaries directly. Keep version numbers aligned across `package.json`, `manifest.json`, and the share bundle.

## Maintainer Docs
- `docs/MAINTAINERS.md` for architecture, packaging, and manual test checklist.
- `docs/RELEASE.md` for release steps and artifact handling.
- `docs/SUPPORT.md` for issue intake and triage flow.

## Upstream Tracking
- MCP spec/org: https://github.com/modelcontextprotocol
- MCPB CLI: https://github.com/modelcontextprotocol/mcpb
- SDK: `@modelcontextprotocol/sdk`

## Security & Configuration Tips
- Never hard-code personal paths; rely on `resolvePath` and default directories (`~/Documents`, `~/.pdf-toolkit-files`).
- Scrub PDFs or CSVs before committing, and point contributors to local-only credentials files when testing protected documents.

## Autonomous Maintainer Run Contract

When the maintainer has authorized an autonomous tranche or epic, do not stop
after planning, a single Bead, or a small progress report. Follow
`docs/ORCHESTRATION.md` and continue through ready work until the tranche's exit
criteria are met or a genuine human gate is reached.

- Use Beads as the durable scheduler; claim one bounded task per execution lane.
- Use Agent Mail for identity, inboxes, handoffs, and file reservations when it
  is healthy. Use isolated worktrees even when reservations are available.
- Code-changing parallel lanes use dedicated worktrees under
  `/home/mat/Sites/pdf-tools-worktrees/`; do not edit the shared checkout.
- Commit locally at coherent checkpoints. The control tower batches merges and
  Git pushes at milestones to limit downstream build-minute costs.
- Every implementation lane must verify, adversarially review, record evidence,
  hand off, release reservations, and either take the next ready task or stop at
  an explicit gate.
- Progress updates are informational and do not require the maintainer to say
  “continue.” Ask only when authority, credentials, money, irreversible state,
  legal/commercial judgment, or a materially ambiguous product choice is needed.
- Never autonomously publish a release, execute a signature, disclose an
  unpatched vulnerability, post contractual/legal claims, spend money, or alter
  production/external data. Those remain human gates.
- If context is compacted or a session restarts, recover from Git, Beads,
  `docs/ORCHESTRATION.md`, Agent Mail, and the evidence ledger rather than
  relying on chat history.

<!-- BEGIN BEADS INTEGRATION v:1 profile:full hash:d4f96305 -->
## Issue Tracking with bd (beads)

**IMPORTANT**: This project uses **bd (beads)** for ALL issue tracking. Do NOT use markdown TODOs, task lists, or other tracking methods.

### Why bd?

- Dependency-aware: Track blockers and relationships between issues
- Git-friendly: Dolt-powered version control with native sync
- Agent-optimized: JSON output, ready work detection, discovered-from links
- Prevents duplicate tracking systems and confusion

### Quick Start

**Check for ready work:**

```bash
bd ready --json
```

**Create new issues:**

```bash
bd create "Issue title" --description="Detailed context" -t bug|feature|task -p 0-4 --json
bd create "Issue title" --description="What this issue is about" -p 1 --deps discovered-from:bd-123 --json
```

**Claim and update:**

```bash
bd update <id> --claim --json
bd update bd-42 --priority 1 --json
```

**Complete work:**

```bash
bd close bd-42 --reason "Completed" --json
```

### Issue Types

- `bug` - Something broken
- `feature` - New functionality
- `task` - Work item (tests, docs, refactoring)
- `epic` - Large feature with subtasks
- `chore` - Maintenance (dependencies, tooling)

### Priorities

- `0` - Critical (security, data loss, broken builds)
- `1` - High (major features, important bugs)
- `2` - Medium (default, nice-to-have)
- `3` - Low (polish, optimization)
- `4` - Backlog (future ideas)

### Workflow for AI Agents

1. **Check ready work**: `bd ready` shows unblocked issues
2. **Claim your task atomically**: `bd update <id> --claim`
3. **Work on it**: Implement, test, document
4. **Discover new work?** Create linked issue:
   - `bd create "Found bug" --description="Details about what was found" -p 1 --deps discovered-from:<parent-id>`
5. **Complete**: `bd close <id> --reason "Done"`

### Auto-Sync

bd automatically syncs via Dolt:

- Each write auto-commits to Dolt history
- Use `bd dolt push`/`bd dolt pull` for remote sync
- No manual export/import needed!

### Important Rules

- ✅ Use bd for ALL task tracking
- ✅ Always use `--json` flag for programmatic use
- ✅ Link discovered work with `discovered-from` dependencies
- ✅ Check `bd ready` before asking "what should I work on?"
- ❌ Do NOT create markdown TODO lists
- ❌ Do NOT use external issue trackers
- ❌ Do NOT duplicate tracking systems

For more details, see README.md and docs/QUICKSTART.md.

## Landing the Plane (Session Completion)

**When ending a work session**, you MUST complete ALL steps below. Work is NOT complete until `git push` succeeds.

**MANDATORY WORKFLOW:**

1. **File issues for remaining work** - Create issues for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **PUSH TO REMOTE** - This is MANDATORY:
   ```bash
   git pull --rebase
   bd dolt push
   git push
   git status  # MUST show "up to date with origin"
   ```
5. **Clean up** - Clear stashes, prune remote branches
6. **Verify** - All changes committed AND pushed
7. **Hand off** - Provide context for next session

**CRITICAL RULES:**
- Work is NOT complete until `git push` succeeds
- NEVER stop before pushing - that leaves work stranded locally
- NEVER say "ready to push when you are" - YOU must push
- If push fails, resolve and retry until it succeeds

<!-- END BEADS INTEGRATION -->
