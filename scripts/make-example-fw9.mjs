// Rebuilds example-fw9.pdf: the repository's W-9 (Rev. December 2014)
// sample with playful fictional values. It starts from the 2025 fixture
// (commit ae46b0d6), sets the values below with pdf-lib, regenerates their
// appearances, then drops every object nothing refers to any more
// (dropUnreferencedObjects, the helper the rewrite path uses), so no earlier
// value survives in an orphaned appearance stream. pdf-lib saves it with the
// same cross-reference stream layout as before.
//
//   node scripts/make-example-fw9.mjs   (needs git)
//
// Same fields filled as before, checkboxes unchanged (all off). Every name,
// business and place is invented; "ZZ" is not a real state.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";

import { dropUnreferencedObjects } from "../server/helpers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_COMMIT = "ae46b0d6";
const PAGE = "topmostSubform[0].Page1[0]";
export const EXAMPLE_FW9_VALUES = Object.freeze({
  [`${PAGE}.f1_1[0]`]: "Captain Marigold Featherbottom",
  [`${PAGE}.f1_2[0]`]: "Featherbottom's Flying Pancake Emporium LLC",
  [`${PAGE}.FederalClassification[0].f1_4[0]`]: "Pancake guild (syrup division)",
  [`${PAGE}.Exemptions[0].f1_6[0]`]: "YUM",
  [`${PAGE}.Address[0].f1_7[0]`]: "7 Waffle Iron Way, Suite 3.14",
  [`${PAGE}.Address[0].f1_8[0]`]: "Syrup Springs, ZZ 00000 (behind the big oak)",
  [`${PAGE}.f1_9[0]`]: "Bureau of Whimsical Paperwork",
  [`${PAGE}.f1_10[0]`]: "Stack #42, extra butter",
});

const source = execFileSync("git", ["show", `${SOURCE_COMMIT}:example-fw9.pdf`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
const document = await PDFDocument.load(source, { updateMetadata: false });
const form = document.getForm();
for (const [name, value] of Object.entries(EXAMPLE_FW9_VALUES)) form.getTextField(name).setText(value);
form.updateFieldAppearances();
dropUnreferencedObjects(document);
writeFileSync(path.join(ROOT, "example-fw9.pdf"), await document.save({ updateFieldAppearances: false }));
console.log("wrote example-fw9.pdf");
