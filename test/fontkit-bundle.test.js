/**
 * The licence texts of `@pdf-lib/fontkit` and of the packages bundled in its
 * `dist/fontkit.umd.js`, against the record that describes them.
 *
 * `vendor/fontkit-bundle/bundle.provenance.json` was derived by rebuilding
 * that one file from source, so everything it says is a statement about one
 * exact bundle. These tests read the record and the bytes on disk directly,
 * not through `scripts/fontkit-bundle.mjs`, and then check that the module's
 * verifiers refuse what they exist to refuse: a drifted or extra licence file,
 * and a bundle or lock entry other than the one the record describes.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  FONTKIT_BUNDLE_FILES,
  FONTKIT_BUNDLE_PROVENANCE,
  FONTKIT_BUNDLE_PROVENANCE_PATH,
  verifyFontkitBundle,
  verifyFontkitBundleBuild,
  verifyFontkitLockEntry,
} from "../scripts/fontkit-bundle.mjs";
import { generateCycloneDxSbom } from "../package-for-friend.js";
import { validatePackedFontkitBundle } from "../scripts/smoke-mcpb.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const record = JSON.parse(readFileSync(path.join(REPO_ROOT, FONTKIT_BUNDLE_PROVENANCE_PATH), "utf8"));
const rootLock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function walk(root, relativeDirectory) {
  const files = [];
  for (const entry of readdirSync(path.join(root, ...relativeDirectory.split("/")), { withFileTypes: true })) {
    const relativePath = `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walk(root, relativePath));
    else files.push(relativePath);
  }
  return files.sort();
}

const temporaryRoots = [];
function temporaryRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "pdf-tools-fontkit-bundle-"));
  temporaryRoots.push(root);
  return root;
}
afterEach(() => {
  while (temporaryRoots.length > 0) rmSync(temporaryRoots.pop(), { recursive: true, force: true });
});

/** A tree that holds the shipped licence files and nothing else, as a staged package does. */
function stagedLicenceTree() {
  const root = temporaryRoot();
  for (const file of record.files) {
    const destination = path.join(root, ...file.path.split("/"));
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, ...file.path.split("/")), destination);
  }
  return root;
}

/** A tree with an installed `@pdf-lib/fontkit` carrying the given bundle bytes. */
function installedFontkitTree(bundleBytes = readFileSync(path.join(REPO_ROOT, record.bundle.path))) {
  const root = stagedLicenceTree();
  const packageDirectory = path.join(root, "node_modules", "@pdf-lib", "fontkit");
  mkdirSync(path.join(packageDirectory, "dist"), { recursive: true });
  copyFileSync(
    path.join(REPO_ROOT, "node_modules", "@pdf-lib", "fontkit", "package.json"),
    path.join(packageDirectory, "package.json"),
  );
  writeFileSync(path.join(root, ...record.bundle.path.split("/")), bundleBytes);
  return root;
}

describe("the fontkit licence record", () => {
  it("binds every shipped file by size and SHA-256, and the directory holds nothing else", () => {
    expect(record.files.length).toBe(36);
    for (const file of record.files) {
      const bytes = readFileSync(path.join(REPO_ROOT, ...file.path.split("/")));
      expect(bytes.length, file.path).toBe(file.size_bytes);
      expect(sha256(bytes), file.path).toBe(file.sha256);
    }
    expect(walk(REPO_ROOT, "vendor/fontkit-bundle"))
      .toEqual([...record.files.map(file => file.path), FONTKIT_BUNDLE_PROVENANCE_PATH].sort());
    expect([...FONTKIT_BUNDLE_FILES].sort()).toEqual(record.files.map(file => file.path).sort());
  });

  it("describes the dist/fontkit.umd.js that is installed", () => {
    const bytes = readFileSync(path.join(REPO_ROOT, "node_modules", "@pdf-lib", "fontkit", "dist", "fontkit.umd.js"));
    expect(record.bundle.path).toBe("node_modules/@pdf-lib/fontkit/dist/fontkit.umd.js");
    expect(bytes.length).toBe(record.bundle.size_bytes);
    expect(sha256(bytes)).toBe(record.bundle.sha256);
    const manifest = JSON.parse(readFileSync(
      path.join(REPO_ROOT, "node_modules", "@pdf-lib", "fontkit", "package.json"),
      "utf8",
    ));
    expect(manifest.main).toBe("dist/fontkit.umd.js");
    expect(manifest.version).toBe(record.package.version);
    expect(verifyFontkitBundleBuild(REPO_ROOT, "checkout")).toEqual(record.bundle);
  });

  it("describes the @pdf-lib/fontkit the lock pins", () => {
    const self = record.components.find(component => component.name === record.package.name);
    expect(rootLock.packages["node_modules/@pdf-lib/fontkit"]).toMatchObject({
      version: record.package.version,
      integrity: self.integrity,
      resolved: self.tarball,
    });
    expect(verifyFontkitLockEntry(rootLock)).toBe("node_modules/@pdf-lib/fontkit");
  });

  it("gives every component a licence text and uses every licence text", () => {
    const shipped = new Set(record.files.map(file => file.path));
    const used = new Set();
    for (const component of record.components) {
      expect(component.licence_texts?.length, `${component.name} ${component.version}`).toBeGreaterThan(0);
      for (const text of component.licence_texts) {
        expect(shipped.has(text.path), text.path).toBe(true);
        expect(text.path.startsWith("vendor/fontkit-bundle/licenses/"), text.path).toBe(true);
        used.add(text.path);
      }
    }
    const licenceFiles = record.files.map(file => file.path).filter(file => file.includes("/licenses/"));
    expect(licenceFiles.length).toBe(35);
    expect(licenceFiles.filter(file => !used.has(file))).toEqual([]);
    expect(record.files.map(file => file.path).filter(file => !file.includes("/licenses/")))
      .toEqual(["vendor/fontkit-bundle/NOTICE.md"]);
  });
});

describe("licence texts that cover all of a package's code", () => {
  it("ships the zlib notice for pako's Zlib part, with its copyright lines", () => {
    const pako = FONTKIT_BUNDLE_PROVENANCE.components.find(component => component.name === "pako");
    const zlib = pako.licence_texts.find(text => text.path.endsWith("zlib-notice.txt"));
    const notice = readFileSync(path.join(REPO_ROOT, zlib.path), "utf8");
    expect(notice).toContain("(C) 1995-2013 Jean-loup Gailly and Mark Adler");
    expect(notice).toContain("3. This notice may not be removed or altered from any source distribution.");
  });

  it("concludes MIT AND Apache-2.0 for brotli and ships both texts", () => {
    const brotli = FONTKIT_BUNDLE_PROVENANCE.components.find(component => component.name === "@pdf-lib/brotli");
    expect(brotli.concluded).toBe("MIT AND Apache-2.0");
    expect(brotli.licence_texts.map(text => path.basename(text.path))).toEqual(["SPDX-MIT.txt", "SPDX-Apache-2.0.txt"]);
  });
});

describe("verifyFontkitBundle", () => {
  it("accepts a staged tree without the provenance record", () => {
    expect(() => verifyFontkitBundle(stagedLicenceTree(), "staged tree")).not.toThrow();
  });

  it("throws on a drifted licence file", () => {
    const root = stagedLicenceTree();
    const target = path.join(root, "vendor", "fontkit-bundle", "licenses", "pako@1.0.11.txt");
    writeFileSync(target, `${readFileSync(target, "utf8")}\n`);
    expect(() => verifyFontkitBundle(root, "staged tree"))
      .toThrow(/drifted at vendor\/fontkit-bundle\/licenses\/pako@1\.0\.11\.txt/);
  });

  it("throws on a drifted notice", () => {
    const root = stagedLicenceTree();
    writeFileSync(path.join(root, "vendor", "fontkit-bundle", "NOTICE.md"), "# edited\n");
    expect(() => verifyFontkitBundle(root, "staged tree")).toThrow(/drifted at vendor\/fontkit-bundle\/NOTICE\.md/);
  });

  it("throws on an extra file, at the top level and under licenses/", () => {
    const top = stagedLicenceTree();
    writeFileSync(path.join(top, "vendor", "fontkit-bundle", "EXTRA.txt"), "extra");
    expect(() => verifyFontkitBundle(top, "staged tree"))
      .toThrow(/unreviewed file: vendor\/fontkit-bundle\/EXTRA\.txt/);
    const nested = stagedLicenceTree();
    writeFileSync(path.join(nested, "vendor", "fontkit-bundle", "licenses", "extra@1.0.0.txt"), "extra");
    expect(() => verifyFontkitBundle(nested, "staged tree"))
      .toThrow(/unreviewed file: vendor\/fontkit-bundle\/licenses\/extra@1\.0\.0\.txt/);
  });

  it("throws on a missing file", () => {
    const root = stagedLicenceTree();
    rmSync(path.join(root, "vendor", "fontkit-bundle", "licenses", "SPDX-MIT.txt"));
    expect(() => verifyFontkitBundle(root, "staged tree"))
      .toThrow(/missing vendor\/fontkit-bundle\/licenses\/SPDX-MIT\.txt/);
  });
});

describe("verifyFontkitBundleBuild and verifyFontkitLockEntry", () => {
  it("accept the bundle the record describes", () => {
    expect(verifyFontkitBundleBuild(installedFontkitTree(), "staged tree").sha256).toBe(record.bundle.sha256);
  });

  it("refuse a different bundle", () => {
    const original = readFileSync(path.join(REPO_ROOT, record.bundle.path));
    const patched = Buffer.from(original);
    patched[patched.length - 2] ^= 0x20;
    expect(() => verifyFontkitBundleBuild(installedFontkitTree(patched), "staged tree"))
      .toThrow(/carries a node_modules\/@pdf-lib\/fontkit\/dist\/fontkit\.umd\.js that .* does not describe/);
  });

  it("refuse a tree without the bundle", () => {
    expect(() => verifyFontkitBundleBuild(stagedLicenceTree(), "staged tree"))
      .toThrow(/no readable @pdf-lib\/fontkit package/);
  });

  it("refuse a lock that pins another @pdf-lib/fontkit, or none", () => {
    const bumped = structuredClone(rootLock);
    bumped.packages["node_modules/@pdf-lib/fontkit"].version = "1.1.2";
    expect(() => verifyFontkitLockEntry(bumped)).toThrow(/pins @pdf-lib\/fontkit@1\.1\.2/);
    const retarballed = structuredClone(rootLock);
    retarballed.packages["node_modules/@pdf-lib/fontkit"].integrity = "sha512-" + Buffer.alloc(64).toString("base64");
    expect(() => verifyFontkitLockEntry(retarballed)).toThrow(/Re-derive the record/);
    const absent = structuredClone(rootLock);
    delete absent.packages["node_modules/@pdf-lib/fontkit"];
    expect(() => verifyFontkitLockEntry(absent)).toThrow(/exactly one @pdf-lib\/fontkit/);
  });
});

describe("the packed MCPB fontkit check", () => {
  const productionLock = {
    ...rootLock,
    packages: Object.fromEntries(Object.entries(rootLock.packages)
      .filter(([packagePath, lockedPackage]) => packagePath === "" || lockedPackage.dev !== true)),
  };
  const sharePackage = JSON.parse(readFileSync(path.join(REPO_ROOT, "pdf-toolkit-mcp-share", "package.json"), "utf8"));
  const sbom = generateCycloneDxSbom(productionLock, sharePackage, {
    installedPackagePaths: new Set(Object.keys(productionLock.packages).filter(Boolean)),
  });

  it("accepts a packed tree whose licence texts, bundle and bill agree", () => {
    expect(validatePackedFontkitBundle(sbom, installedFontkitTree())).toEqual({ bundled: 34 });
  });

  it("refuses a bill that lacks a bundled component or its edge", () => {
    const tree = installedFontkitTree();
    const dropped = structuredClone(sbom);
    dropped.components = dropped.components.filter(component =>
      component["bom-ref"] !== "urn:pdf-tools:fontkit-bundled:pako@1.0.11");
    expect(() => validatePackedFontkitBundle(dropped, tree))
      .toThrow(/does not carry the fontkit bundled component urn:pdf-tools:fontkit-bundled:pako@1\.0\.11/);
    const detached = structuredClone(sbom);
    for (const entry of detached.dependencies) {
      entry.dependsOn = entry.dependsOn.filter(ref => ref !== "urn:pdf-tools:fontkit-bundled:pako@1.0.11");
    }
    expect(() => validatePackedFontkitBundle(detached, tree))
      .toThrow(/does not attach urn:pdf-tools:fontkit-bundled:pako@1\.0\.11 to @pdf-lib\/fontkit/);
  });

  it("refuses a packed tree without the licence texts", () => {
    const tree = installedFontkitTree();
    rmSync(path.join(tree, "vendor", "fontkit-bundle", "licenses", "pako@1.0.11.txt"));
    expect(() => validatePackedFontkitBundle(sbom, tree)).toThrow(/packed MCPB is missing/);
  });
});
