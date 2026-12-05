# Ground-truth annotation protocol: answer boxes on flat forms

Purpose: a hand-checked list of every place a person filling the form would write, tick or sign, used to measure an automatic box detector. You are producing the ground truth. Judge what is a box by LOOKING at the rendered page, as a person filling the form would. Never use any automatic box detector (none exists yet; do not write one). You may use the printed lines, boxes and text positions from `vectors` to snap coordinates exactly once you have decided by eye what a box is.

Directory: /tmp/claude-1000/-home-mat-Sites-pdf-tools-worktrees/a62f1504-6cab-44db-a483-9d9230de12d1/scratchpad/flat-forms/
Tools (run from that directory): `node scripts/annotate-tools.mjs <command> ...`
- `render <pdf> <page> <out.png> [scale]`: page with a grid every 10 pt (red lines and labels every 50 pt).
- `crop <pdf> <page> <x> <y> <w> <h> <out.png> [scale]`: zoomed region with the same grid; use it to read coordinates precisely.
- `vectors <pdf> <page>`: JSON of printed lines (`o` h/v, x1 y1 x2 y2), printed rectangles (x y w h) and text items (t, x, y, w, h).
- `overlay <pdf> <page> <boxes.json> <out.png> [scale]`: draws your boxes (numbered by `id`) on the page, colour by kind.
Write your PNGs into `annot/renders/` (create it). Do not modify the PDFs or the scripts.

Coordinates: points, TOP-LEFT origin, relative to the page MediaBox (for every form here the MediaBox starts at 0,0, there is no crop and no rotation, so the render's top-left is 0,0 and one grid square is 10 pt). x grows right, y grows down. Round to 0.5 pt.

Which pages: annotate every page that has places to fill in, up to 2 pages per form (if a form has more than 2 such pages, take the first 2 and say which). Skip pages that are only instructions.

What counts as a box (one entry each):
- `text`: a place to write words or numbers: an empty rectangle meant for an answer, a blank answer line, a run of underscores, an empty table cell meant to be filled, the space after "Name:" when the form clearly expects the answer there.
  - Rectangle: the box is the rectangle's inner area. If the field's label is printed INSIDE the rectangle (top-left corner, small type), the box is the part of the rectangle below/after that label.
  - Answer line (a printed horizontal rule or underscores to write on): x and width span the line; the bottom edge (y + height) is the line itself; the top is 12 pt above the line, or less if other printed text sits closer above. Add `"line": true`.
  - A table: one box per empty cell meant to be filled. Leave out cells that are pre-printed.
  - A cell in a tall column with no rule above its own line (the column is open above, as IRS totals columns often are): the box is that line's row only, from where the row above it ends (or the shading beside the line number ends) down to the rule below, not the whole open rectangle. (Added 2026-12-04 after a second annotation disagreed on it.)
  - Characters a cell prints as part of the answer's format (a decimal point, "%", "miles", a currency sign, "/ /" date separators) do not shrink the box: the box is the whole cell. A label printed in the cell's top-left still does. (Added 2026-12-04, same reason.)
- `checkbox`: a small square (or ☐ glyph, or "[ ]") to tick. The box is the square itself. If several form a choice ("Yes / No"), each is its own entry; put the option word in `label`.
- `comb`: a row of separate equal cells for one value, one character per cell (ID numbers, postcodes, digit-by-digit amounts). One entry for the whole row of cells that belong to ONE value, with `cells`: the number of cells. If a value is split into printed groups (e.g. DD | MM | YYYY, or an NI number in groups), make one entry per group, each with its own `cells`, and the same `label` plus a part note (e.g. "Date of birth (DD)").
- `date`: a place for a date that is NOT a comb (a box or line labelled Date, Date of birth, etc.). A date written in comb cells is a `comb` whose label says date.
- `signature`: a place to sign (labelled Signature, Sign here, Signed, etc.).
Do NOT include: boxes marked for official use only ("For IRS use only", "Office use", "Do not write in this area"), pre-printed values, decorative frames that contain the whole section (only the answer areas inside them), logos, or headings.

Fields of each entry: `id` (unique within the form, e.g. "p1-07"), `page`, `kind`, `label` (the printed label that names the answer, verbatim and short, in the form's language; for a table cell: "column header / row header"), `x`, `y`, `width`, `height`, plus `line: true` for answer lines and `cells: n` for combs. Optional `note` for anything ambiguous.

Procedure for each page:
1. `render` it and look at it. List every answer place you see, top to bottom, left to right.
2. Get exact edges: use `vectors` (rules and rectangles near each place) and `crop` to check; snap to the printed rule or rectangle edge.
3. Write the boxes to `annot/<pdf-file-name-without-.pdf>.json` as `{ "file": "<pdf file name>", "pages_annotated": [..], "pages_skipped": [{ "page": n, "reason": "..." }], "boxes": [ ... ] }`.
4. `overlay` the page and LOOK at it. Fix every box that is misplaced, too big, too small, missing or extra. Repeat until the overlay matches the form. Then crop-check two or three dense areas at a higher scale.
5. Keep the final overlay PNG for each annotated page.

Report back per form: the JSON path, pages annotated or skipped with reasons, box counts by kind, the final overlay PNG paths, and anything ambiguous you decided (and how). Be honest about uncertainty; do not pad or invent boxes.
