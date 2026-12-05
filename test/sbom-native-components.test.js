/**
 * The bill has to describe the native code, not just the npm graph.
 *
 * `SBOM.cdx.json` is generated from `package-lock.json`, so for as long as the
 * QPDF WebAssembly runtime shipped without components it was an accurate
 * inventory of the wrong thing: complete about npm, silent about the only
 * compiled-from-source code in either artifact. The notices shipped and
 * `SHARE-PROVENANCE.json` hashed every file, so nothing was unlicensed — but a
 * consumer reading the SBOM would have concluded there was no native code.
 *
 * Everything asserted here is re-derived from `sources.lock.json` and the
 * shipped notice manifest, deliberately NOT from
 * `runtime.provenance.json`, which is what the generator reads. Deriving both
 * sides from the same record would only prove the generator agrees with
 * itself; deriving them from two records that a build must keep in step means
 * a source added to the lock without a component fails here.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  generateCycloneDxSbom,
  validateCycloneDxSbom,
} from "../package-for-friend.js";
import {
  deriveQpdfWasmSbomComponents,
  deriveQpdfWasmSbomDependencies,
  QPDF_WASM_BUILD_TOOL_COMPONENT,
  QPDF_WASM_BUILD_TOOLCHAIN_BOM_REF,
  QPDF_WASM_RUNTIME_COMPONENT_BOM_REF,
  QPDF_WASM_SBOM_COMPONENTS,
} from "../scripts/qpdf-wasm-sbom.mjs";
import { QPDF_WASM_RUNTIME_PROVENANCE } from "../scripts/qpdf-wasm-runtime.mjs";
import { FLAT_FORM_FONT_COMPONENT_BOM_REF } from "../scripts/flat-form-font.mjs";
import { packageNameFromLockPath } from "../scripts/npm-license-provenance.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RECIPE_DIR = path.join(REPO_ROOT, "vendor", "qpdf-wasm");
const RUNTIME_DIR = path.join(RECIPE_DIR, "runtime");
const FONT_DIR = path.join(REPO_ROOT, "vendor", "fonts");
const FONTKIT_BUNDLE_DIR = path.join(REPO_ROOT, "vendor", "fontkit-bundle");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const sourcesLock = JSON.parse(await fs.readFile(path.join(RECIPE_DIR, "sources.lock.json"), "utf8"));
const noticeManifest = JSON.parse(
  await fs.readFile(path.join(RUNTIME_DIR, "licenses", "manifest.json"), "utf8"),
);
const shareLock = JSON.parse(
  await fs.readFile(path.join(REPO_ROOT, "pdf-toolkit-mcp-share", "package-lock.json"), "utf8"),
);
const sharePackage = JSON.parse(
  await fs.readFile(path.join(REPO_ROOT, "pdf-toolkit-mcp-share", "package.json"), "utf8"),
);
const sbom = generateCycloneDxSbom(shareLock, sharePackage);
const componentsByRef = new Map(sbom.components.map(component => [component["bom-ref"], component]));
const componentsByName = new Map(
  sbom.components.map(component => [`${component.name}@${component.version}`, component]),
);

/** The notice entries that are not a pinned source's own or supplementary notice. */
const sourceKeys = new Set(sourcesLock.sources.map(source => `${source.name} ${source.version}`));
const toolchainNotices = noticeManifest.files.filter(notice => {
  if (/^(.+?) (\d\S*) bundled-code notices$/.test(notice.component)) return false;
  const primary = /^(.+?) (\d\S*)$/.exec(notice.component);
  return !(primary && sourceKeys.has(`${primary[1]} ${primary[2]}`));
});

describe("every pinned native source reaches the bill of materials", () => {
  it("has a component for each source in sources.lock.json", () => {
    expect(sourcesLock.sources.length).toBeGreaterThan(0);
    for (const source of sourcesLock.sources) {
      const component = componentsByName.get(`${source.name}@${source.version}`);
      expect(component, `${source.name} ${source.version} has no SBOM component`).toBeTruthy();
      expect(component.type).toBe("library");
      expect(component.scope).toBe("required");
    }
  });

  it("hashes each source component against the pinned source archive, not an invented digest", () => {
    for (const source of sourcesLock.sources) {
      const component = componentsByName.get(`${source.name}@${source.version}`);
      expect(component.hashes).toEqual([{ alg: "SHA-256", content: source.sha256 }]);
      expect(component.purl).toContain(`sha256%3A${source.sha256}`);
      expect(component.externalReferences).toContainEqual({
        type: "source-distribution",
        url: source.url,
        comment: "Pinned upstream source archive this component was built from",
        hashes: [{ alg: "SHA-256", content: source.sha256 }],
      });
    }
  });

  it("gives each source component the licence its own shipped notice claims", () => {
    for (const source of sourcesLock.sources) {
      const notice = noticeManifest.files.find(
        entry => entry.component === `${source.name} ${source.version}`,
      );
      expect(notice, `${source.name} ships no primary notice`).toBeTruthy();
      const component = componentsByName.get(`${source.name}@${source.version}`);
      expect(component.licenses).toEqual([{ expression: notice.spdx }]);
    }
  });

  it("points every source component at the notice bytes that actually ship", async () => {
    for (const source of sourcesLock.sources) {
      const component = componentsByName.get(`${source.name}@${source.version}`);
      const noticeReferences = component.externalReferences.filter(reference => reference.type === "license");
      expect(noticeReferences.length).toBeGreaterThan(0);
      for (const reference of noticeReferences) {
        const bytes = await fs.readFile(path.join(REPO_ROOT, ...reference.url.split("/")));
        expect(sha256(bytes), `${reference.url} digest`).toBe(reference.hashes[0].content);
      }
    }
  });

  /*
   * The regression this file exists for. A future source added to
   * `sources.lock.json` must not be able to reach a shipped artifact without
   * reaching the bill: the derivation is exercised against a lock that has one
   * more source than the real one, and the component set has to grow with it.
   */
  it("cannot silently skip a newly pinned source", () => {
    const provenance = structuredClone(QPDF_WASM_RUNTIME_PROVENANCE);
    provenance.build.sources.push({
      name: "openjpeg",
      version: "2.5.4",
      filename: "openjpeg-2.5.4.tar.gz",
      url: "https://example.invalid/openjpeg-2.5.4.tar.gz",
      sha256: "f".repeat(64),
    });
    // A source with no notice is a licence gap, and the derivation says so
    // rather than quietly dropping the component.
    expect(() => deriveQpdfWasmSbomComponents(provenance))
      .toThrow(/ships no licence notice: openjpeg 2\.5\.4/);

    provenance.notices.components.push({
      component: "openjpeg 2.5.4",
      spdx: "BSD-2-Clause",
      file: "licenses/OPENJPEG-LICENSE.txt",
      sha256: "e".repeat(64),
    });
    // A notice that does not ship is also a gap, for the same reason.
    expect(() => deriveQpdfWasmSbomComponents(provenance))
      .toThrow(/is not a shipped runtime asset/);

    provenance.runtime_assets.files.push({
      path: "vendor/qpdf-wasm/runtime/licenses/OPENJPEG-LICENSE.txt",
      sha256: "e".repeat(64),
      size_bytes: 1,
    });
    const grown = deriveQpdfWasmSbomComponents(provenance);
    expect(grown.length).toBe(QPDF_WASM_SBOM_COMPONENTS.length + 1);
    const added = grown.find(component => component.name === "openjpeg");
    expect(added.version).toBe("2.5.4");
    expect(added.hashes).toEqual([{ alg: "SHA-256", content: "f".repeat(64) }]);
    expect(added.licenses).toEqual([{ expression: "BSD-2-Clause" }]);
    // And it hangs off the runtime rather than floating free.
    const [runtimeEdge] = deriveQpdfWasmSbomDependencies(grown);
    expect(runtimeEdge.ref).toBe(QPDF_WASM_RUNTIME_COMPONENT_BOM_REF);
    expect(runtimeEdge.dependsOn).toContain(added["bom-ref"]);
  });

  it("refuses a notice it cannot classify instead of ignoring it", () => {
    const provenance = structuredClone(QPDF_WASM_RUNTIME_PROVENANCE);
    provenance.notices.components.push({
      component: "something nobody described",
      spdx: "MIT",
      file: "licenses/MYSTERY.txt",
      sha256: "d".repeat(64),
    });
    expect(() => deriveQpdfWasmSbomComponents(provenance)).toThrow(/not classifiable/);
  });

  it("refuses a notice whose digest disagrees with the file that ships", () => {
    const provenance = structuredClone(QPDF_WASM_RUNTIME_PROVENANCE);
    provenance.notices.components[0].sha256 = "c".repeat(64);
    expect(() => deriveQpdfWasmSbomComponents(provenance)).toThrow(/digest disagrees with the shipped asset/);
  });
});

describe("toolchain code that ships is a component; the compiler is not", () => {
  it("lists every Emscripten-linked library the runtime redistributes", () => {
    expect(toolchainNotices.length).toBeGreaterThan(0);
    const expressions = new Set(QPDF_WASM_SBOM_COMPONENTS.map(component => component.licenses[0].expression));
    for (const notice of toolchainNotices) {
      expect(expressions.has(notice.spdx), `no component carries ${notice.component}`).toBe(true);
    }
    // musl, compiler-rt, libc++, libc++abi, libunwind and the generated
    // runtime are linked into `qpdf.wasm`, so each owes a component.
    const toolchainComponents = QPDF_WASM_SBOM_COMPONENTS
      .filter(component => component.group === "emscripten");
    expect(toolchainComponents.length).toBe(toolchainNotices.length);
    for (const component of toolchainComponents) {
      expect(component.type).toBe("library");
      expect(component.scope).toBe("required");
      expect(component.purl).toMatch(/^pkg:generic\/emscripten\//);
      const linkage = component.properties.find(p => p.name === "pdf-tools:qpdf-wasm-linkage")?.value;
      expect(linkage).toMatch(/qpdf\.(wasm|mjs)/);
    }
  });

  it("hashes toolchain libraries against the pinned build image rather than inventing a digest", () => {
    const digest = QPDF_WASM_RUNTIME_PROVENANCE.build.toolchain.digest.replace(/^sha256:/, "");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    for (const component of QPDF_WASM_SBOM_COMPONENTS.filter(entry => entry.group === "emscripten")) {
      expect(component.hashes).toEqual([{ alg: "SHA-256", content: digest }]);
      const subject = component.properties.find(p => p.name === "pdf-tools:qpdf-wasm-hash-subject")?.value;
      expect(subject).toMatch(/image digest/);
      expect(subject).toMatch(/no separately isolable source archive/);
    }
  });

  it("records the build image as tooling and keeps it out of the shipped inventory", () => {
    expect(QPDF_WASM_BUILD_TOOL_COMPONENT.type).toBe("container");
    expect(QPDF_WASM_BUILD_TOOL_COMPONENT["bom-ref"]).toBe(QPDF_WASM_BUILD_TOOLCHAIN_BOM_REF);
    expect(QPDF_WASM_BUILD_TOOL_COMPONENT.purl)
      .toContain(QPDF_WASM_RUNTIME_PROVENANCE.build.toolchain.digest);
    expect(sbom.metadata.tools.components).toEqual([QPDF_WASM_BUILD_TOOL_COMPONENT]);
    expect(componentsByRef.has(QPDF_WASM_BUILD_TOOLCHAIN_BOM_REF)).toBe(false);
    expect(sbom.dependencies.some(entry => entry.ref === QPDF_WASM_BUILD_TOOLCHAIN_BOM_REF)).toBe(false);
  });
});

describe("the native half of the bill hangs off the runtime that ships it", () => {
  it("covers every shipped runtime file with a hashed reference", () => {
    const referenced = new Map();
    for (const component of [...sbom.components, ...sbom.metadata.tools.components]) {
      for (const reference of component.externalReferences || []) {
        if (!reference.url.startsWith("vendor/qpdf-wasm/runtime/")) continue;
        referenced.set(reference.url, reference.hashes?.[0]?.content);
      }
    }
    for (const asset of QPDF_WASM_RUNTIME_PROVENANCE.runtime_assets.files) {
      expect(referenced.has(asset.path), `${asset.path} is shipped but unreferenced`).toBe(true);
      expect(referenced.get(asset.path), `${asset.path} digest`).toBe(asset.sha256);
    }
  });

  it("attaches every native component to the runtime, and the runtime to the application", () => {
    const runtime = componentsByRef.get(QPDF_WASM_RUNTIME_COMPONENT_BOM_REF);
    expect(runtime).toBeTruthy();
    const edges = new Map(sbom.dependencies.map(entry => [entry.ref, entry.dependsOn]));
    const runtimeChildren = edges.get(QPDF_WASM_RUNTIME_COMPONENT_BOM_REF);
    const nativeRefs = QPDF_WASM_SBOM_COMPONENTS
      .map(component => component["bom-ref"])
      .filter(ref => ref !== QPDF_WASM_RUNTIME_COMPONENT_BOM_REF);
    expect([...runtimeChildren].sort()).toEqual([...nativeRefs].sort());
    for (const ref of nativeRefs) {
      expect(edges.has(ref), `${ref} has no dependency entry`).toBe(true);
      expect(edges.get(ref)).toEqual([]);
    }
    expect(edges.get(sbom.metadata.component["bom-ref"]))
      .toContain(QPDF_WASM_RUNTIME_COMPONENT_BOM_REF);
  });

  it("counts the npm graph, the native graph, the vendored fonts and the fontkit-bundled packages, each from its own record", async () => {
    const npmComponents = Object.keys(shareLock.packages).length - 1;
    const nativeComponents = sourcesLock.sources.length + toolchainNotices.length + 1;
    const fontComponents = (await fs.readdir(FONT_DIR)).filter(name => /\.(ttf|otf)$/i.test(name)).length;
    expect(fontComponents).toBe(1);
    // Every row of the shipped NOTICE.md table except the package itself.
    const fontkitBundledComponents = noticeRows.length - 1;
    expect(fontkitBundledComponents).toBe(34);
    const total = npmComponents + nativeComponents + fontComponents + fontkitBundledComponents;
    expect(sbom.components.length).toBe(total);
    expect(sbom.dependencies.length).toBe(total + 1);
  });
});

/*
 * The rows of the shipped `vendor/fontkit-bundle/NOTICE.md` table, read as an
 * independent statement of what `@pdf-lib/fontkit` bundles. The generator
 * reads `bundle.provenance.json` instead, which does not ship.
 */
const noticeRows = (await fs.readFile(path.join(FONTKIT_BUNDLE_DIR, "NOTICE.md"), "utf8"))
  .split(/\r?\n/)
  .filter(line => line.startsWith("| ") && !line.startsWith("| Component") && !line.startsWith("| ---"))
  .map(line => {
    const [identity, licence, role, texts] = line.split("|").slice(1, -1).map(cell => cell.trim());
    const separator = identity.lastIndexOf(" ");
    return {
      name: identity.slice(0, separator),
      version: identity.slice(separator + 1),
      // "MIT (concluded: MIT AND Apache-2.0)": what the package declares, and
      // the licence the shipped code carries when that is more.
      licence: licence.replace(/ \(concluded: [^)]+\)$/, ""),
      concluded: licence.match(/ \(concluded: ([^)]+)\)$/)?.[1] ?? null,
      role,
      texts: [...texts.matchAll(/`([^`]+)`/g)].map(match => `vendor/fontkit-bundle/${match[1]}`),
    };
  });

/*
 * The vendored font, checked against the font and licence bytes on disk
 * rather than against `vendor/fonts/fonts.provenance.json`, which is what the
 * generator reads.
 */
const fontBytes = await fs.readFile(path.join(FONT_DIR, "NotoSans-Regular.ttf"));
const licenceBytes = await fs.readFile(path.join(FONT_DIR, "OFL.txt"));
const spdxIds = JSON.parse(
  await fs.readFile(path.join(REPO_ROOT, "vendor", "npm-licenses", "spdx-license-ids.json"), "utf8"),
).ids;

describe("the vendored font reaches the bill of materials", () => {

  it("lists the shipped font as a file component hashed against its bytes", () => {
    const component = componentsByRef.get(FLAT_FORM_FONT_COMPONENT_BOM_REF);
    expect(component).toBeTruthy();
    expect(component.type).toBe("file");
    expect(component.version).toBe("2.015");
    expect(component.hashes).toEqual([{ alg: "SHA-256", content: sha256(fontBytes) }]);
    const distribution = component.externalReferences.find(reference => reference.type === "distribution");
    expect(distribution.url).toBe("vendor/fonts/NotoSans-Regular.ttf");
    expect(distribution.hashes[0].content).toBe(sha256(fontBytes));
  });

  it("licenses it under the OFL text that ships beside it", () => {
    expect(licenceBytes.toString("utf8")).toMatch(/SIL Open Font License, Version 1\.1/);
    expect(spdxIds).toContain("OFL-1.1-no-RFN");
    const component = componentsByRef.get(FLAT_FORM_FONT_COMPONENT_BOM_REF);
    expect(component.licenses).toEqual([{ license: { id: "OFL-1.1-no-RFN" } }]);
    const licence = component.externalReferences.find(reference => reference.type === "license");
    expect(licence.url).toBe("vendor/fonts/OFL.txt");
    expect(licence.hashes[0].content).toBe(sha256(licenceBytes));
  });

  it("points at the upstream release archive it was taken from", () => {
    const component = componentsByRef.get(FLAT_FORM_FONT_COMPONENT_BOM_REF);
    const source = component.externalReferences.find(reference => reference.type === "source-distribution");
    expect(source.url).toBe(
      "https://github.com/notofonts/latin-greek-cyrillic/releases/download/NotoSans-v2.015/NotoSans-v2.015.zip",
    );
    expect(source.hashes[0].content).toBe("0c34df072a3fa7efbb7cbf34950e1f971a4447cffe365d3a359e2d4089b958f5");
  });

  it("attaches the font to the application and gives it no children", () => {
    const edges = new Map(sbom.dependencies.map(entry => [entry.ref, entry.dependsOn]));
    expect(edges.get(sbom.metadata.component["bom-ref"])).toContain(FLAT_FORM_FONT_COMPONENT_BOM_REF);
    expect(edges.get(FLAT_FORM_FONT_COMPONENT_BOM_REF)).toEqual([]);
  });

  it("rejects a bill whose font component was edited after generation", () => {
    const tampered = structuredClone(sbom);
    tampered.components.find(component => component["bom-ref"] === FLAT_FORM_FONT_COMPONENT_BOM_REF)
      .licenses = [{ license: { id: "MIT" } }];
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/font component does not exactly cover/);
  });

  it("rejects a bill that detaches the font from the application", () => {
    const tampered = structuredClone(sbom);
    const rootRef = tampered.metadata.component["bom-ref"];
    const rootEntry = tampered.dependencies.find(entry => entry.ref === rootRef);
    rootEntry.dependsOn = rootEntry.dependsOn.filter(ref => ref !== FLAT_FORM_FONT_COMPONENT_BOM_REF);
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/dependency edges do not exactly cover root/);
  });
});

describe("the generated bill is validated, not trusted", () => {
  it("rejects a native component that was edited after generation", () => {
    const tampered = structuredClone(sbom);
    const target = tampered.components.find(
      component => component["bom-ref"] === QPDF_WASM_RUNTIME_COMPONENT_BOM_REF,
    );
    target.hashes[0].content = "0".repeat(64);
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/native component does not exactly cover/);
  });

  it("rejects a bill that drops a native component", () => {
    const tampered = structuredClone(sbom);
    tampered.components = tampered.components.filter(
      component => component["bom-ref"] !== "urn:pdf-tools:qpdf-wasm-source:zlib@1.3.2",
    );
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/component coverage mismatch/);
  });

  it("rejects a bill that detaches the runtime from the application", () => {
    const tampered = structuredClone(sbom);
    const rootRef = tampered.metadata.component["bom-ref"];
    const rootEntry = tampered.dependencies.find(entry => entry.ref === rootRef);
    rootEntry.dependsOn = rootEntry.dependsOn.filter(
      ref => ref !== QPDF_WASM_RUNTIME_COMPONENT_BOM_REF,
    );
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/dependency edges do not exactly cover root/);
  });

  it("rejects a bill that forgets the build toolchain", () => {
    const tampered = structuredClone(sbom);
    delete tampered.metadata.tools;
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/build toolchain as build tooling/);
  });
});

/*
 * The packages bundled inside `@pdf-lib/fontkit`'s `dist/fontkit.umd.js`, in
 * both bills: the share ZIP's (an install specification) and the MCPB's (an
 * installed tree, here every production lock path). Checked against the
 * shipped NOTICE.md table and the licence bytes on disk.
 */
describe("the packages bundled in @pdf-lib/fontkit reach both bills of materials", () => {
  const rootLock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));
  const productionLock = {
    ...rootLock,
    packages: Object.fromEntries(Object.entries(rootLock.packages)
      .filter(([packagePath, lockedPackage]) => packagePath === "" || lockedPackage.dev !== true)),
  };
  const installedPackagePaths = new Set(Object.keys(productionLock.packages).filter(Boolean));
  const mcpbSbom = generateCycloneDxSbom(productionLock, sharePackage, { installedPackagePaths });
  const bills = [["share ZIP", sbom, shareLock, {}], ["MCPB", mcpbSbom, productionLock, { installedPackagePaths }]];
  const bundledRows = noticeRows.filter(row => !(row.name === "@pdf-lib/fontkit" && row.version === "1.1.1"));
  const refFor = row => `urn:pdf-tools:fontkit-bundled:${row.name}@${row.version}`;
  const fontkitRef = bill => bill.components.find(component => component.properties?.some(property =>
    property.name === "pdf-tools:npm-package-path" && property.value === "node_modules/@pdf-lib/fontkit"))["bom-ref"];

  it.each(bills)("lists every bundled package with its declared licence in the %s bill", (label, bill) => {
    expect(bundledRows.length).toBe(34);
    const byRef = new Map(bill.components.map(component => [component["bom-ref"], component]));
    for (const row of bundledRows) {
      const component = byRef.get(refFor(row));
      expect(component, `${label} bill omits ${row.name} ${row.version}`).toBeTruthy();
      expect(component.name).toBe(row.name);
      expect(component.version).toBe(row.version);
      expect(component.purl).toBe(`pkg:npm/${row.name.split("/").map(encodeURIComponent).join("/")}@${row.version}`);
      const licence = component.licenses[0];
      // The npm rule: an SPDX id only for a single listed identifier, an
      // expression for a compound declaration such as pako's.
      if (row.concluded) expect(licence).toEqual({ expression: row.concluded, acknowledgement: "concluded" });
      else if (row.licence.includes(" ")) expect(licence).toEqual({ expression: row.licence, acknowledgement: "declared" });
      else expect(licence).toEqual({ license: { id: row.licence, acknowledgement: "declared" } });
      expect(spdxIds).toEqual(expect.arrayContaining((row.concluded ?? row.licence).replace(/[()]/g, "").split(/ (?:AND|OR) /)));
      const licenceReferences = component.externalReferences.filter(reference => reference.type === "license");
      expect(licenceReferences.map(reference => reference.url)).toEqual(row.texts);
      for (const reference of licenceReferences) {
        expect(reference.hashes).toEqual([{
          alg: "SHA-256",
          content: sha256(readFileSync(path.join(REPO_ROOT, ...reference.url.split("/")))),
        }]);
      }
      const properties = new Map(component.properties.map(property => [property.name, property.value]));
      expect(properties.get("pdf-tools:fontkit-bundled-in")).toMatch(/^@pdf-lib\/fontkit 1\.1\.1 dist\/fontkit\.umd\.js /);
      expect(properties.get("pdf-tools:fontkit-bundle-role")).toBe(row.role);
      expect(properties.has("pdf-tools:npm-package-path")).toBe(false);
      expect(component.hashes).toHaveLength(1);
      expect(component.hashes[0].alg).toMatch(/^SHA-(1|512)$/);
    }
    // The build tools are listed too, and say they are emitted code.
    for (const name of ["@rollup/plugin-commonjs", "@babel/helpers"]) {
      const component = bill.components.find(candidate => candidate.name === name);
      expect(component.properties.find(property => property.name === "pdf-tools:fontkit-bundle-role").value)
        .toMatch(/^build tool: .*(emitted|inlined) into the bundle/);
    }
  });

  it.each(bills)("hangs every bundled package off @pdf-lib/fontkit in the %s bill", (label, bill) => {
    const edges = new Map(bill.dependencies.map(entry => [entry.ref, entry.dependsOn]));
    const fontkitEdges = edges.get(fontkitRef(bill));
    const pakoLockRef = bill.components.find(component => component.properties?.some(property =>
      property.name === "pdf-tools:npm-package-path" && property.value === "node_modules/pako"))["bom-ref"];
    expect([...fontkitEdges].sort()).toEqual([pakoLockRef, ...bundledRows.map(refFor)].sort());
    for (const row of bundledRows) expect(edges.get(refFor(row)), refFor(row)).toEqual([]);
    expect(edges.get(bill.metadata.component["bom-ref"])).not.toContain(refFor(bundledRows[0]));
  });

  it.each(bills)("points the @pdf-lib/fontkit component in the %s bill at the licence text shipped beside it", (label, bill) => {
    const component = bill.components.find(candidate => candidate["bom-ref"] === fontkitRef(bill));
    const properties = component.properties.filter(property => property.name.startsWith("pdf-tools:fontkit-bundle-"));
    const textPath = "vendor/fontkit-bundle/licenses/@pdf-lib__fontkit@1.1.1.upstream-foliojs-fontkit.txt";
    const textHash = sha256(readFileSync(path.join(REPO_ROOT, ...textPath.split("/"))));
    expect(properties.find(property => property.name === "pdf-tools:fontkit-bundle-package-licence-text").value)
      .toMatch(new RegExp(`^${textPath.replace(/[.@]/g, "\\$&")} sha256:${textHash}; shipped beside the artifact, not inside the package`));
    // The package itself still ships no licence text, and the bill does not
    // claim that it does.
    expect(component.properties.some(property => property.name === "pdf-tools:npm-license-file")).toBe(false);
  });

  it.each(bills)("gives brotli the licence its shipped code carries, and pako its zlib text, in the %s bill", (label, bill) => {
    const brotli = bill.components.find(component => component["bom-ref"] === "urn:pdf-tools:fontkit-bundled:@pdf-lib/brotli@0.0.0");
    expect(brotli.licenses).toEqual([{ expression: "MIT AND Apache-2.0", acknowledgement: "concluded" }]);
    expect(brotli.properties.find(property => property.name === "pdf-tools:fontkit-bundle-licence-basis").value)
      .toContain("the package itself declares MIT");
    const pako = bill.components.find(component => component["bom-ref"] === "urn:pdf-tools:fontkit-bundled:pako@1.0.11");
    expect(pako.licenses).toEqual([{ expression: "(MIT AND Zlib)", acknowledgement: "declared" }]);
    expect(pako.externalReferences.filter(reference => reference.type === "license").map(reference => reference.url))
      .toContain("vendor/fontkit-bundle/licenses/pako@1.0.11.zlib-notice.txt");
  });

  it("rejects a bill whose bundled component was edited after generation", () => {
    const tampered = structuredClone(sbom);
    tampered.components.find(component => component["bom-ref"] === "urn:pdf-tools:fontkit-bundled:pako@1.0.11")
      .licenses = [{ license: { id: "MIT" } }];
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/fontkit bundled component does not exactly cover urn:pdf-tools:fontkit-bundled:pako@1\.0\.11/);
  });

  it("rejects a bill that drops a bundled component", () => {
    const tampered = structuredClone(sbom);
    tampered.components = tampered.components.filter(component =>
      component["bom-ref"] !== "urn:pdf-tools:fontkit-bundled:dfa@1.2.0");
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage)).toThrow(/component coverage mismatch/);
  });

  it("rejects a bill that detaches a bundled component from @pdf-lib/fontkit", () => {
    const tampered = structuredClone(sbom);
    const entry = tampered.dependencies.find(candidate => candidate.ref === fontkitRef(tampered));
    entry.dependsOn = entry.dependsOn.filter(ref => ref !== "urn:pdf-tools:fontkit-bundled:dfa@1.2.0");
    expect(() => validateCycloneDxSbom(tampered, shareLock, sharePackage))
      .toThrow(/dependency edges do not exactly cover node_modules\/@pdf-lib\/fontkit/);
  });

  it("refuses to describe a @pdf-lib/fontkit other than the one the record was derived from", () => {
    const bumped = structuredClone(shareLock);
    const fontkitPath = Object.keys(bumped.packages).find(packagePath =>
      packagePath && packageNameFromLockPath(packagePath) === "@pdf-lib/fontkit");
    bumped.packages[fontkitPath].integrity = "sha512-" + Buffer.alloc(64).toString("base64");
    // The npm licence evidence is bound to the integrity too; both refuse.
    expect(() => generateCycloneDxSbom(bumped, sharePackage)).toThrow(/different tarball|bundle\.provenance\.json/);
  });
});
