import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// .vercelignore decides what `vercel deploy` uploads. Its patterns follow
// .gitignore rules: one without a slash before its end matches at any depth,
// so "vendor/" would also drop remote/vendor/ and the hosted server would fail
// at boot on Vercel while every local test still passed. This checks that no
// file the hosted functions run from is left out.

const ROOT = new URL("../", import.meta.url);
const RUNTIME = ["api/", "remote/", "server/", "public/", "package.json", "vercel.json"];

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

  it("uploads every file the hosted functions run from", () => {
    expect(files).toContain("remote/vendor/vercel-firewall-1.2.6/rate-limit.cjs");
    expect(files.map(file => [file, ignoredBy(patterns, file)]).filter(([, line]) => line)).toEqual([]);
  });
});
