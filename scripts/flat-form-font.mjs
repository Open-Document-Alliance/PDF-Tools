/*
 * The single description of the vendored font that both packagers ship, and
 * its CycloneDX component, derived from the committed record
 * `vendor/fonts/fonts.provenance.json` rather than from a list anyone keeps by
 * hand.
 *
 * `server/flat-form.js` loads `vendor/fonts/NotoSans-Regular.ttf` relative to
 * its own location and embeds a subset of it into every PDF `fill_flat_form`
 * writes, so the font has to sit at that same path in the checkout, in the
 * MCPB and in the share ZIP. The SIL Open Font License requires its text to
 * travel with the font, so `OFL.txt` (and the short `NOTICE.md`) ship beside
 * it. The provenance record itself stays in the checkout, the same way
 * `vendor/qpdf-wasm/runtime.provenance.json` does.
 *
 * Every shipped file carries its size and SHA-256 in the record, so a packager
 * asserts that what it staged is what was reviewed instead of merely that a
 * file of the right name exists.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSpdxLicenseId } from "./npm-license-provenance.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

export const FLAT_FORM_FONT_DIRECTORY = "vendor/fonts";
export const FLAT_FORM_FONT_PROVENANCE_PATH = "vendor/fonts/fonts.provenance.json";
export const FLAT_FORM_FONT_COMPONENT_BOM_REF = "urn:pdf-tools:font:noto-sans-regular";

export const FLAT_FORM_FONT_PROVENANCE = Object.freeze(JSON.parse(readFileSync(
  path.join(REPO_ROOT, ...FLAT_FORM_FONT_PROVENANCE_PATH.split("/")),
  "utf8",
)));

function compareCodePoints(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function fileWithRole(provenance, role) {
  const matches = provenance.files.filter(file => file.role === role);
  if (matches.length !== 1) {
    throw new Error(`Font provenance must name exactly one ${role} file; found ${matches.length}`);
  }
  return matches[0];
}

/*
 * Repository-relative paths, which are also the archive-relative paths in both
 * the MCPB and the share ZIP.
 */
export const FLAT_FORM_FONT_ASSETS = Object.freeze(
  [...FLAT_FORM_FONT_PROVENANCE.files]
    .sort((left, right) => compareCodePoints(left.path, right.path))
    .map(file => {
      if (!file.path.startsWith(`${FLAT_FORM_FONT_DIRECTORY}/`) || file.path.slice(FLAT_FORM_FONT_DIRECTORY.length + 1).includes("/")) {
        throw new Error(`Font provenance names a file outside ${FLAT_FORM_FONT_DIRECTORY}/: ${file.path}`);
      }
      if (file.path === FLAT_FORM_FONT_PROVENANCE_PATH) {
        throw new Error("Font provenance cannot list itself as a shipped file");
      }
      if (!/^[0-9a-f]{64}$/.test(file.sha256) || !Number.isInteger(file.size_bytes) || file.size_bytes <= 0) {
        throw new Error(`Font provenance carries no usable size and SHA-256 for ${file.path}`);
      }
      return Object.freeze({ path: file.path, sha256: file.sha256, size_bytes: file.size_bytes });
    }),
);

export const FLAT_FORM_FONT_FILES = Object.freeze(FLAT_FORM_FONT_ASSETS.map(asset => asset.path));

/** The file `server/flat-form.js` loads. */
export const FLAT_FORM_FONT_FILE = fileWithRole(FLAT_FORM_FONT_PROVENANCE, "font").path;

/**
 * Asserts that `vendor/fonts/` under `rootDir` holds exactly the reviewed
 * bytes: no missing file, no drifted content, and nothing extra apart from the
 * provenance record itself (present in the checkout, absent from a staged
 * tree). Throws with the offending path, because every caller treats a
 * mismatch as fatal.
 */
export function verifyFlatFormFont(rootDir = REPO_ROOT, label = "checkout") {
  const directory = path.join(rootDir, ...FLAT_FORM_FONT_DIRECTORY.split("/"));
  const entries = readdirSync(directory, { withFileTypes: true });
  const expectedPaths = new Set(FLAT_FORM_FONT_FILES);
  for (const entry of entries) {
    const relativePath = `${FLAT_FORM_FONT_DIRECTORY}/${entry.name}`;
    if (relativePath === FLAT_FORM_FONT_PROVENANCE_PATH && entry.isFile()) continue;
    if (!entry.isFile()) {
      throw new Error(`Vendored font directory in the ${label} contains a non-regular entry: ${relativePath}`);
    }
    if (!expectedPaths.has(relativePath)) {
      throw new Error(`Vendored font directory in the ${label} carries an unreviewed file: ${relativePath}`);
    }
  }
  for (const asset of FLAT_FORM_FONT_ASSETS) {
    let bytes;
    try {
      bytes = readFileSync(path.join(rootDir, ...asset.path.split("/")));
    } catch (error) {
      throw new Error(`Vendored font in the ${label} is missing ${asset.path}: ${error.message}`);
    }
    const digest = sha256(bytes);
    if (bytes.length !== asset.size_bytes || digest !== asset.sha256) {
      throw new Error(
        `Vendored font in the ${label} drifted at ${asset.path}: `
        + `expected ${asset.size_bytes}/${asset.sha256}, found ${bytes.length}/${digest}`,
      );
    }
  }
  return FLAT_FORM_FONT_ASSETS;
}

function property(name, value) {
  return { name: `pdf-tools:${name}`, value };
}

/**
 * The font as a CycloneDX 1.6 component. It is a file shipped verbatim (and
 * subset into generated PDFs at run time), so its type is `file`; it is not
 * linked code and it carries no data set.
 */
export function deriveFlatFormFontSbomComponent(provenance = FLAT_FORM_FONT_PROVENANCE) {
  const { font, source } = provenance;
  if (!isSpdxLicenseId(font.license)) {
    throw new Error(`Font licence is not a pinned SPDX identifier: ${font.license}`);
  }
  const fontFile = fileWithRole(provenance, "font");
  const licenceFile = fileWithRole(provenance, "license");
  const noticeFile = fileWithRole(provenance, "notice");
  return {
    type: "file",
    "bom-ref": FLAT_FORM_FONT_COMPONENT_BOM_REF,
    name: font.name,
    version: font.version,
    scope: "required",
    description: `${font.name} ${font.version} (${font.build}), shipped at ${fontFile.path} in both the MCPB `
      + `and the share ZIP; ${font.use}.`,
    copyright: font.copyright,
    purl: `pkg:generic/notofonts/${encodeURIComponent(path.posix.basename(fontFile.path))}`
      + `@${encodeURIComponent(font.version)}`
      + `?checksum=${encodeURIComponent(`sha256:${fontFile.sha256}`)}`
      + `&download_url=${encodeURIComponent(fontFile.path)}`,
    hashes: [{ alg: "SHA-256", content: fontFile.sha256 }],
    licenses: [{ license: { id: font.license } }],
    externalReferences: [
      {
        type: "distribution",
        url: fontFile.path,
        comment: "Font file as shipped",
        hashes: [{ alg: "SHA-256", content: fontFile.sha256 }],
      },
      {
        type: "source-distribution",
        url: source.url,
        comment: `Upstream release archive; the font is its member ${fontFile.source_member}`,
        hashes: [{ alg: "SHA-256", content: source.sha256 }],
      },
      {
        type: "license",
        url: licenceFile.path,
        comment: `Licence text (${font.license}) as shipped beside the font`,
        hashes: [{ alg: "SHA-256", content: licenceFile.sha256 }],
      },
      {
        type: "documentation",
        url: noticeFile.path,
        comment: "Notice naming the font, its source and its licence, shipped beside the font",
        hashes: [{ alg: "SHA-256", content: noticeFile.sha256 }],
      },
    ],
    properties: [
      property("font-source-member", fontFile.source_member),
      property("font-use", font.use),
    ],
  };
}

export const FLAT_FORM_FONT_SBOM_COMPONENTS = Object.freeze([deriveFlatFormFontSbomComponent()]);
export const FLAT_FORM_FONT_SBOM_DEPENDENCIES = Object.freeze(
  FLAT_FORM_FONT_SBOM_COMPONENTS.map(component => ({ ref: component["bom-ref"], dependsOn: [] })),
);
