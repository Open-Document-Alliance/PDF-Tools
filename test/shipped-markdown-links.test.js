// Markdown that ships inside a package must not link to repository files by
// relative path. README.md is copied into the MCPB, the share package and the
// Agent/Codex plugin, none of which carry docs/, so a link such as
// `docs/LOCAL_OCR.md` resolves on GitHub but is dead in the package a user
// installs. The v0.17.1 plugin package shipped six such links. The Claude
// plugin ships its own README and skill, listed here too.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED_MARKDOWN = [
  // MCPB, share package, Agent/Codex plugin
  "README.md",
  "pdf-toolkit-mcp-share/README.md",
  "plugins/pdf-tools-workflow/skills/pdf-tools-workflow/SKILL.md",
  "pdf-toolkit-mcp-share/plugins/pdf-tools-workflow/skills/pdf-tools-workflow/SKILL.md",
  // Claude plugin (scripts/build-claude-plugin.mjs)
  "scripts/claude-plugin/README.md",
  "scripts/claude-plugin/skills/pdf-tools/SKILL.md",
  // Hosted plugins, which copy their whole plugin folder
  "plugins/pdf-tools-hosted/skills/pdf-tools/SKILL.md",
  "plugins/pdf-forms/skills/pdf-forms/SKILL.md",
];

// Link targets outside fenced code blocks (``` or ~~~): inline links and
// images, whose text may hold one level of brackets and whose title may use
// double quotes, single quotes or parentheses; reference definitions, but not
// footnotes; and HTML href and src attributes.
function linkTargets(markdown) {
  const prose = markdown.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "");
  const text = String.raw`(?:[^\[\]]|\[[^\[\]]*\])*`;
  const title = String.raw`(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?`;
  const inline = new RegExp(String.raw`!?\[${text}\]\(\s*(?:<([^>]*)>|([^)\s]+))${title}\s*\)`, "g");
  const targets = [...prose.matchAll(inline)].map(m => m[1] ?? m[2]);
  for (const m of prose.matchAll(/^ {0,3}\[(?!\^)[^\]]+\]:\s*(?:<([^>]*)>|(\S+))/gm)) targets.push(m[1] ?? m[2]);
  for (const m of prose.matchAll(/<(?:a|img)\b[^>]*?\s(?:href|src)\s*=\s*["']([^"']*)["']/gi)) targets.push(m[1]);
  return targets;
}

function isPackageSafe(target) {
  return /^(https?:|mailto:)/i.test(target) || target.startsWith("#");
}

describe("markdown that ships in packages", () => {
  it("finds the links it checks", () => {
    expect(linkTargets("See [a](docs/A.md), ![i](x.png) and [b](https://e.com).\n\n[r]: docs/R.md\n"))
      .toEqual(["docs/A.md", "x.png", "https://e.com", "docs/R.md"]);
    expect(linkTargets("[`a[0]`](docs/B.md 'title') [c](<docs/c d.md> (t))\n"))
      .toEqual(["docs/B.md", "docs/c d.md"]);
    expect(linkTargets('<a href="docs/H.md">h</a> <img src="i.png">\n')).toEqual(["docs/H.md", "i.png"]);
    expect(linkTargets("[^1]: Some note\n")).toEqual([]);
    expect(linkTargets("```\n[a](docs/A.md)\n```\n~~~\n```\n[b](docs/B.md)\n~~~\n[c](docs/C.md)\n"))
      .toEqual(["docs/C.md"]);
  });

  for (const file of SHIPPED_MARKDOWN) {
    it(`${file} links only to absolute URLs or in-page anchors`, () => {
      const targets = linkTargets(fs.readFileSync(path.join(ROOT, file), "utf8"));
      expect(targets.filter(target => !isPackageSafe(target))).toEqual([]);
    });
  }
});
