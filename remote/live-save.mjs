/**
 * Save only the live document.
 *
 * pdf-lib writes every indirect object its context holds. A regenerated field
 * appearance gets a new object number while the replaced one is still
 * written, and a document re-saved from its own bytes keeps whatever an
 * earlier writer left unreferenced. Every hosted tool that returns a PDF saves
 * through here, so an output never carries a replaced value or an earlier
 * revision's leftovers.
 *
 * Order matters:
 * 1. Build field appearances, only for a form the tool already opened (asking
 *    pdf-lib for the form would create one). This reads pdf-lib's internal
 *    formCache, which is safe because package.json pins pdf-lib exactly;
 *    recheck it on any pdf-lib upgrade (test/remote-live-save.test.js fails
 *    if it stops working).
 * 2. Flush, so embedded fonts and pages are written into the references
 *    already allocated for them; an object pointing at an unflushed reference
 *    would otherwise look like a dangling one and be kept.
 * 3. Drop every object the trailer no longer reaches.
 * 4. Save without regenerating appearances: they were built in step 1, and
 *    nothing built after the purge may leave an unreferenced object behind.
 */
import { dropUnreferencedObjects } from "../server/helpers.js";

export async function saveLiveDocument(document, { updateFieldAppearances = true, ...options } = {}) {
  if (updateFieldAppearances) document.formCache.getValue()?.updateFieldAppearances();
  await document.flush();
  dropUnreferencedObjects(document);
  return document.save({ ...options, updateFieldAppearances: false });
}
