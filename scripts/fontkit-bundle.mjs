/*
 * The licence texts of `@pdf-lib/fontkit` and of the packages bundled inside
 * its `dist/fontkit.umd.js`, the shipped file list both packagers derive from
 * them, and the CycloneDX components for the bundled packages. Everything here
 * is derived from the committed record `vendor/fontkit-bundle/bundle.provenance.json`
 * rather than from a list anyone keeps by hand.
 *
 * `@pdf-lib/fontkit` declares MIT and ships no licence text, and the one build
 * Node loads (its package `main`, the UMD bundle) carries the code of 32 other
 * package versions (30 packages) and of 2 build helpers in a single file. None of them appears in `package-lock.json`, so
 * the npm half of the bill could not name them and no licence text travelled
 * with them. The record names each one with the licence text that covers it,
 * and binds itself to the exact bundle bytes, so the texts ship at
 * `vendor/fontkit-bundle/` in the MCPB and the share ZIP, and each bundled
 * package becomes a component that hangs off `@pdf-lib/fontkit` in the bill.
 *
 * The provenance record itself stays in the checkout, the same way
 * `vendor/fonts/fonts.provenance.json` does. Every shipped file carries its
 * size and SHA-256 in the record, so a packager asserts that what it staged is
 * what was reviewed instead of merely that a file of the right name exists.
 * The record describes one bundle, so wherever an installed
 * `@pdf-lib/fontkit` is present, its `dist/fontkit.umd.js` has to be that
 * bundle, and a lockfile that pins any other `@pdf-lib/fontkit` stops the
 * build: the record would then describe code that does not ship.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isSpdxLicenseExpression,
  licenseEntryForDeclaredString,
  packageNameFromLockPath,
} from "./npm-license-provenance.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

export const FONTKIT_BUNDLE_DIRECTORY = "vendor/fontkit-bundle";
export const FONTKIT_BUNDLE_PROVENANCE_PATH = "vendor/fontkit-bundle/bundle.provenance.json";
export const FONTKIT_BUNDLED_COMPONENT_BOM_REF_PREFIX = "urn:pdf-tools:fontkit-bundled:";

export const FONTKIT_BUNDLE_PROVENANCE = Object.freeze(JSON.parse(readFileSync(
  path.join(REPO_ROOT, ...FONTKIT_BUNDLE_PROVENANCE_PATH.split("/")),
  "utf8",
)));

function compareCodePoints(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validSizeAndDigest(entry) {
  return /^[0-9a-f]{64}$/.test(entry?.sha256 ?? "") && Number.isInteger(entry?.size_bytes) && entry.size_bytes > 0;
}

/*
 * Repository-relative paths, which are also the archive-relative paths in both
 * the MCPB and the share ZIP.
 */
export const FONTKIT_BUNDLE_ASSETS = Object.freeze(
  [...FONTKIT_BUNDLE_PROVENANCE.files]
    .sort((left, right) => compareCodePoints(left.path, right.path))
    .map(file => {
      if (typeof file.path !== "string" || !file.path.startsWith(`${FONTKIT_BUNDLE_DIRECTORY}/`)
        || path.posix.normalize(file.path) !== file.path) {
        throw new Error(`fontkit bundle provenance names a file outside ${FONTKIT_BUNDLE_DIRECTORY}/: ${file.path}`);
      }
      if (file.path === FONTKIT_BUNDLE_PROVENANCE_PATH) {
        throw new Error("fontkit bundle provenance cannot list itself as a shipped file");
      }
      if (!validSizeAndDigest(file)) {
        throw new Error(`fontkit bundle provenance carries no usable size and SHA-256 for ${file.path}`);
      }
      return Object.freeze({ path: file.path, sha256: file.sha256, size_bytes: file.size_bytes });
    }),
);

export const FONTKIT_BUNDLE_FILES = Object.freeze(FONTKIT_BUNDLE_ASSETS.map(asset => asset.path));

export const FONTKIT_BUNDLE_NOTICE_FILE = `${FONTKIT_BUNDLE_DIRECTORY}/NOTICE.md`;

const ASSETS_BY_PATH = new Map(FONTKIT_BUNDLE_ASSETS.map(asset => [asset.path, asset]));

/** The package whose bundle the record describes, and the bundle itself. */
export const FONTKIT_PACKAGE = Object.freeze({ ...FONTKIT_BUNDLE_PROVENANCE.package });
export const FONTKIT_BUNDLE_BUILD = Object.freeze({ ...FONTKIT_BUNDLE_PROVENANCE.bundle });

const PACKAGE_COMPONENT = (() => {
  const matches = FONTKIT_BUNDLE_PROVENANCE.components.filter(component =>
    component.name === FONTKIT_PACKAGE.name && component.version === FONTKIT_PACKAGE.version);
  if (matches.length !== 1) {
    throw new Error(`fontkit bundle provenance must describe ${FONTKIT_PACKAGE.name} itself exactly once`);
  }
  return matches[0];
})();

/** The bundled packages: every component except `@pdf-lib/fontkit` itself. */
const BUNDLED_COMPONENTS = FONTKIT_BUNDLE_PROVENANCE.components.filter(component => component !== PACKAGE_COMPONENT);

/*
 * Consistency of the record with itself, checked once at import so no caller
 * can ship a component without a licence text, or a licence text nothing uses.
 */
(() => {
  if (!ASSETS_BY_PATH.has(FONTKIT_BUNDLE_NOTICE_FILE)) {
    throw new Error(`fontkit bundle provenance does not ship ${FONTKIT_BUNDLE_NOTICE_FILE}`);
  }
  if (FONTKIT_BUNDLE_BUILD.path !== `node_modules/${FONTKIT_PACKAGE.name}/dist/fontkit.umd.js`
    || !validSizeAndDigest(FONTKIT_BUNDLE_BUILD)) {
    throw new Error("fontkit bundle provenance does not bind the package's dist/fontkit.umd.js by size and SHA-256");
  }
  const used = new Set();
  for (const component of FONTKIT_BUNDLE_PROVENANCE.components) {
    if (!Array.isArray(component.licence_texts) || component.licence_texts.length === 0) {
      throw new Error(`fontkit bundle provenance gives ${component.name} ${component.version} no licence text`);
    }
    if (component.concluded !== undefined
      && (!isSpdxLicenseExpression(component.concluded) || typeof component.concluded_basis !== "string" || component.concluded_basis === "")) {
      throw new Error(`fontkit bundle provenance gives ${component.name} ${component.version} a concluded licence that is not a valid SPDX expression with its basis`);
    }
    for (const text of component.licence_texts) {
      if (!ASSETS_BY_PATH.has(text.path)) {
        throw new Error(`Licence text for ${component.name} ${component.version} is not a shipped file: ${text.path}`);
      }
      used.add(text.path);
    }
  }
  const unused = FONTKIT_BUNDLE_FILES.filter(file => file !== FONTKIT_BUNDLE_NOTICE_FILE && !used.has(file));
  if (unused.length > 0) {
    throw new Error(`fontkit bundle provenance ships licence texts no component uses: ${unused.join(", ")}`);
  }
})();

function walkDirectory(rootDir, relativeDirectory, label) {
  const files = [];
  const directory = path.join(rootDir, ...relativeDirectory.split("/"));
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!FONTKIT_BUNDLE_FILES.some(file => file.startsWith(`${relativePath}/`))) {
        throw new Error(`fontkit licence directory in the ${label} carries an unreviewed directory: ${relativePath}`);
      }
      files.push(...walkDirectory(rootDir, relativePath, label));
    } else if (entry.isFile()) {
      files.push(relativePath);
    } else {
      throw new Error(`fontkit licence directory in the ${label} contains a non-regular entry: ${relativePath}`);
    }
  }
  return files;
}

/**
 * Asserts that `vendor/fontkit-bundle/` under `rootDir` holds exactly the
 * reviewed bytes: no missing file, no drifted content, and nothing extra apart
 * from the provenance record itself (present in the checkout, absent from a
 * staged tree). Throws with the offending path, because every caller treats a
 * mismatch as fatal.
 */
export function verifyFontkitBundle(rootDir = REPO_ROOT, label = "checkout") {
  for (const relativePath of walkDirectory(rootDir, FONTKIT_BUNDLE_DIRECTORY, label)) {
    if (relativePath === FONTKIT_BUNDLE_PROVENANCE_PATH) continue;
    if (!ASSETS_BY_PATH.has(relativePath)) {
      throw new Error(`fontkit licence directory in the ${label} carries an unreviewed file: ${relativePath}`);
    }
  }
  for (const asset of FONTKIT_BUNDLE_ASSETS) {
    let bytes;
    try {
      bytes = readFileSync(path.join(rootDir, ...asset.path.split("/")));
    } catch (error) {
      throw new Error(`fontkit licence directory in the ${label} is missing ${asset.path}: ${error.message}`);
    }
    const digest = sha256(bytes);
    if (bytes.length !== asset.size_bytes || digest !== asset.sha256) {
      throw new Error(
        `fontkit licence directory in the ${label} drifted at ${asset.path}: `
        + `expected ${asset.size_bytes}/${asset.sha256}, found ${bytes.length}/${digest}`,
      );
    }
  }
  return FONTKIT_BUNDLE_ASSETS;
}

/**
 * Asserts that the installed `@pdf-lib/fontkit` under `rootDir` is the
 * package the record describes and that its `dist/fontkit.umd.js` is the exact
 * bundle the record was derived from. A different bundle would make every
 * component and licence text in the record a statement about code that does
 * not ship, so a mismatch throws.
 */
export function verifyFontkitBundleBuild(rootDir = REPO_ROOT, label = "checkout") {
  const packageDirectory = path.join(rootDir, "node_modules", ...FONTKIT_PACKAGE.name.split("/"));
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(packageDirectory, "package.json"), "utf8"));
  } catch (error) {
    throw new Error(`The ${label} has no readable ${FONTKIT_PACKAGE.name} package: ${error.message}`);
  }
  if (manifest.name !== FONTKIT_PACKAGE.name || manifest.version !== FONTKIT_PACKAGE.version) {
    throw new Error(
      `The ${label} carries ${manifest.name}@${manifest.version}, but ${FONTKIT_BUNDLE_PROVENANCE_PATH} `
      + `describes ${FONTKIT_PACKAGE.name}@${FONTKIT_PACKAGE.version}`,
    );
  }
  let bytes;
  try {
    bytes = readFileSync(path.join(rootDir, ...FONTKIT_BUNDLE_BUILD.path.split("/")));
  } catch (error) {
    throw new Error(`The ${label} is missing ${FONTKIT_BUNDLE_BUILD.path}: ${error.message}`);
  }
  const digest = sha256(bytes);
  if (bytes.length !== FONTKIT_BUNDLE_BUILD.size_bytes || digest !== FONTKIT_BUNDLE_BUILD.sha256) {
    throw new Error(
      `The ${label} carries a ${FONTKIT_BUNDLE_BUILD.path} that ${FONTKIT_BUNDLE_PROVENANCE_PATH} does not describe: `
      + `expected ${FONTKIT_BUNDLE_BUILD.size_bytes}/${FONTKIT_BUNDLE_BUILD.sha256}, found ${bytes.length}/${digest}`,
    );
  }
  return FONTKIT_BUNDLE_BUILD;
}

/**
 * The lock package path of the `@pdf-lib/fontkit` the record describes. A
 * lock that pins no such package, more than one, or a different version or
 * tarball fails, because the bundled components would then hang off a package
 * whose bundle nobody derived.
 */
export function verifyFontkitLockEntry(lock) {
  const matches = Object.entries(lock?.packages || {})
    .filter(([packagePath]) => packagePath !== "" && packageNameFromLockPath(packagePath) === FONTKIT_PACKAGE.name);
  if (matches.length !== 1) {
    throw new Error(
      `The locked graph must carry exactly one ${FONTKIT_PACKAGE.name}, the one ${FONTKIT_BUNDLE_PROVENANCE_PATH} `
      + `describes; found ${matches.length}`,
    );
  }
  const [[packagePath, lockedPackage]] = matches;
  if (lockedPackage.version !== FONTKIT_PACKAGE.version || lockedPackage.integrity !== PACKAGE_COMPONENT.integrity) {
    throw new Error(
      `The lock pins ${FONTKIT_PACKAGE.name}@${lockedPackage.version} (${lockedPackage.integrity}), but `
      + `${FONTKIT_BUNDLE_PROVENANCE_PATH} describes ${FONTKIT_PACKAGE.version} (${PACKAGE_COMPONENT.integrity}). `
      + "Re-derive the record for the new bundle before packaging it.",
    );
  }
  return packagePath;
}

function property(name, value) {
  return { name: `pdf-tools:${name}`, value };
}

function integrityHash(integrity) {
  const match = /^(sha(?:1|256|384|512))-([A-Za-z0-9+/=]+)$/.exec(integrity || "");
  if (!match) throw new Error(`Unsupported npm integrity value: ${integrity}`);
  const algorithm = match[1].toUpperCase().replace(/^SHA(\d+)$/, "SHA-$1");
  return { alg: algorithm, content: Buffer.from(match[2], "base64").toString("hex") };
}

function packagePurl(name, version) {
  const encodedName = name.split("/").map(segment => encodeURIComponent(segment)).join("/");
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function bundledIn() {
  return `${FONTKIT_PACKAGE.name} ${FONTKIT_PACKAGE.version} dist/fontkit.umd.js `
    + `(${FONTKIT_BUNDLE_BUILD.path}, sha256:${FONTKIT_BUNDLE_BUILD.sha256})`;
}

export function fontkitBundledComponentBomRef(name, version) {
  return `${FONTKIT_BUNDLED_COMPONENT_BOM_REF_PREFIX}${name}@${version}`;
}

/**
 * One bundled package as a CycloneDX 1.6 component. Its code ships inside
 * another package's file rather than as a package of its own, so it carries no
 * `pdf-tools:npm-package-path`: no installed tree has it at a path. The
 * licence follows the npm rule (`id` only for a pinned SPDX identifier, an
 * `expression` for a compound declaration), and each licence text that ships
 * for it is a `license` reference hashed against the shipped bytes.
 */
function bundledComponent(component) {
  const declared = licenseEntryForDeclaredString(component.declared);
  // Where the shipped code carries more than the package declares (brotli's
  // decoder keeps Google's Apache-2.0 notice), the record gives a concluded
  // expression. CycloneDX takes licences or one expression, not both, so the
  // concluded expression is the licence and the declaration stays a property.
  const licenseEntry = component.concluded
    ? { expression: component.concluded, acknowledgement: "concluded" }
    : declared.entry;
  const basis = component.concluded
    ? `concluded ${component.concluded}: ${component.concluded_basis}; the package itself declares ${component.declared}`
    : declared.basis;
  const licenceTexts = component.licence_texts.map(text => ({ ...text, asset: ASSETS_BY_PATH.get(text.path) }));
  return {
    type: "library",
    "bom-ref": fontkitBundledComponentBomRef(component.name, component.version),
    name: component.name,
    version: component.version,
    scope: "required",
    hashes: [integrityHash(component.integrity)],
    purl: packagePurl(component.name, component.version),
    licenses: [licenseEntry],
    externalReferences: [
      { type: "distribution", url: component.tarball },
      ...licenceTexts.map(text => ({
        type: "license",
        url: text.path,
        comment: `Licence text shipped at ${text.path}; source: ${text.source}`,
        hashes: [{ alg: "SHA-256", content: text.asset.sha256 }],
      })),
    ],
    properties: [
      property("fontkit-bundled-in", bundledIn()),
      property("fontkit-bundle-role", component.role),
      property("fontkit-bundle-modules", String(component.modules)),
      property("fontkit-bundle-licence-basis",
        `${basis}; recorded in ${FONTKIT_BUNDLE_PROVENANCE_PATH} of the PDF Tools source repository`),
      ...licenceTexts.map(text => property("fontkit-bundle-licence-text", `${text.path} sha256:${text.asset.sha256}`)),
      ...licenceTexts
        .filter(text => typeof text.note === "string" && text.note !== "")
        .map(text => property("fontkit-bundle-licence-text-note", `${text.path}: ${text.note}`)),
    ],
  };
}

/** Every bundled package's component, sorted by `bom-ref` so the bill is byte-stable. */
export function deriveFontkitBundledSbomComponents() {
  const components = BUNDLED_COMPONENTS.map(bundledComponent)
    .sort((left, right) => compareCodePoints(left["bom-ref"], right["bom-ref"]));
  if (new Set(components.map(component => component["bom-ref"])).size !== components.length) {
    throw new Error("fontkit bundled SBOM components contain a duplicate bom-ref");
  }
  return components;
}

export const FONTKIT_BUNDLED_SBOM_COMPONENTS = Object.freeze(deriveFontkitBundledSbomComponents());
export const FONTKIT_BUNDLED_COMPONENT_REFS = Object.freeze(
  FONTKIT_BUNDLED_SBOM_COMPONENTS.map(component => component["bom-ref"]),
);
/** The bundled packages bundle nothing further of their own. */
export const FONTKIT_BUNDLED_SBOM_DEPENDENCIES = Object.freeze(
  FONTKIT_BUNDLED_COMPONENT_REFS.map(ref => ({ ref, dependsOn: [] })),
);

/**
 * The extra properties the existing npm component for `@pdf-lib/fontkit`
 * carries. The package ships no licence text (its committed npm evidence
 * records `license_files: []`, and that stays true), so the text that covers
 * it is named as one shipped beside the artifact, with the record's note on
 * where it comes from. Any other package gets nothing.
 */
export function fontkitPackageSbomProperties(name, version) {
  if (name !== FONTKIT_PACKAGE.name || version !== FONTKIT_PACKAGE.version) return [];
  return [
    property("fontkit-bundle-notice", `${FONTKIT_BUNDLE_NOTICE_FILE} sha256:${ASSETS_BY_PATH.get(FONTKIT_BUNDLE_NOTICE_FILE).sha256}`),
    ...PACKAGE_COMPONENT.licence_texts.map(text => property(
      "fontkit-bundle-package-licence-text",
      `${text.path} sha256:${ASSETS_BY_PATH.get(text.path).sha256}; shipped beside the artifact, not inside `
        + `the package; source: ${text.source}${text.note ? `; ${text.note}` : ""}`,
    )),
  ];
}
