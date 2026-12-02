import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";

// .vercelignore decides what `vercel deploy` uploads. Its patterns follow
// .gitignore rules: one without a slash before its end matches at any depth,
// so "vendor/" would also drop remote/vendor/ and the hosted server would fail
// at boot on Vercel while every local test still passed. This checks that no
// file the hosted functions import, wherever it lives, is left out.
//
// The import trace sees string-literal paths only. A path built from a
// template literal or path.join (remote/skills.mjs loads its SKILL.md that
// way, and only logs when the load fails) is covered by the directory check
// instead, so keep both.

const ROOT = new URL("../", import.meta.url);
const RUNTIME = ["api/", "remote/", "server/", "public/", "package.json", "vercel.json"];
const RELATIVE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew URL\(\s*|\brequire\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

/**
 * Every repository file reachable by a relative import, require or
 * `new URL(..., import.meta.url)` from the given entry files, and every such
 * path that names no file. Paths use "/" on every platform.
 */
function reachable(entries) {
  const seen = new Set();
  const missing = [];
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(c|m)?js$/.test(file)) continue;
    for (const [, specifier] of readFileSync(new URL(file, ROOT), "utf8").matchAll(RELATIVE)) {
      const target = posix.normalize(posix.join(posix.dirname(file), specifier));
      if (existsSync(new URL(target, ROOT))) queue.push(target);
      else missing.push(`${file} -> ${specifier}`);
    }
  }
  return { loaded: [...seen], missing };
}

/** The .gitignore subset this file uses: plain names, an optional leading or trailing slash, and "*" inside a name. */
function parse(text) {
  return text.split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#")).map(line => {
    expect(line, `unsupported .vercelignore pattern: ${line}`).toMatch(/^\/?[A-Za-z0-9._*-]+\/?$/);
    const anchored = line.startsWith("/");
    const directory = line.endsWith("/");
    const name = line.replace(/^\/|\/$/g, "");
    const regex = new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    return { line, anchored, directory, regex };
  });
}

function ignoredBy(patterns, file) {
  const segments = file.split("/");
  return patterns.find(({ anchored, directory, regex }) => segments.some((segment, index) => {
    if (anchored && index > 0) return false;
    if (directory && index === segments.length - 1) return false;
    return regex.test(segment);
  }))?.line;
}

describe(".vercelignore", () => {
  const patterns = parse(readFileSync(new URL(".vercelignore", ROOT), "utf8"));
  const files = execFileSync("git", ["ls-files", "--", ...RUNTIME], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);

  it("the check sees a nested directory with an ignored name", () => {
    expect(ignoredBy(parse("vendor/"), "remote/vendor/x/rate-limit.cjs")).toBe("vendor/");
    expect(ignoredBy(parse("/vendor/"), "remote/vendor/x/rate-limit.cjs")).toBeUndefined();
    expect(ignoredBy(parse("/vendor/"), "vendor/qpdf-wasm/build.sh")).toBe("/vendor/");
  });

  it("uploads every file the hosted functions import, wherever it lives", () => {
    const entries = execFileSync("git", ["ls-files", "--", "api/*.js"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
    const { loaded, missing } = reachable(entries);
    expect(missing).toEqual([]);
    expect(loaded).toContain("remote/vendor/vercel-firewall-1.2.6/rate-limit.cjs");
    expect(loaded.map(file => [file, ignoredBy(patterns, file)]).filter(([, line]) => line)).toEqual([]);
  });

  it("uploads every file under the hosted runtime directories", () => {
    expect(files).toContain("remote/vendor/vercel-firewall-1.2.6/rate-limit.cjs");
    expect(files.map(file => [file, ignoredBy(patterns, file)]).filter(([, line]) => line)).toEqual([]);
  });
});
