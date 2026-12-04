// Markdown that ships inside a package must not link to repository files by
// relative path. README.md is copied into the MCPB and every plugin build,
// none of which carry docs/, so a link such as `docs/LOCAL_OCR.md` resolves on
// GitHub but is dead in the package a user installs. The v0.17.1 ChatGPT
// plugin package shipped six such links.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED_MARKDOWN = [
  "README.md",
  "pdf-toolkit-mcp-share/README.md",
  "scripts/claude-plugin/README.md",
  "plugins/pdf-tools-workflow/skills/pdf-tools-workflow/SKILL.md",
];

// Inline links and images, outside fenced code blocks: [text](target) or
// ![alt](target). Reference definitions are matched separately.
function linkTargets(markdown) {
  const prose = markdown.replace(/```[\s\S]*?```/g, "");
  const inline = [...prose.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map(m => m[1]);
  const references = [...prose.matchAll(/^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm)].map(m => m[1]);
  return [...inline, ...references];
}

function isPackageSafe(target) {
  return /^(https?:|mailto:)/i.test(target) || target.startsWith("#");
}

describe("markdown that ships in packages", () => {
  it("finds the links it checks", () => {
    expect(linkTargets("See [a](docs/A.md), ![i](x.png) and [b](https://e.com).\n\n[r]: docs/R.md\n"))
      .toEqual(["docs/A.md", "x.png", "https://e.com", "docs/R.md"]);
    expect(linkTargets("```\n[a](docs/A.md)\n```\n")).toEqual([]);
  });

  for (const file of SHIPPED_MARKDOWN) {
    it(`${file} links only to absolute URLs or in-page anchors`, () => {
      const targets = linkTargets(fs.readFileSync(path.join(ROOT, file), "utf8"));
      expect(targets.filter(target => !isPackageSafe(target))).toEqual([]);
    });
  }
});
