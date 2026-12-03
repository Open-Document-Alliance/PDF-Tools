// Publish the built Claude plugin to the branch the Claude directory tracks.
//
// The directory lists a plugin from one folder of one GitHub repository, and
// that repository and folder can't be changed after submitting
// (https://claude.com/docs/plugins/submit.md). It validates the tracked branch
// as GitHub archives it, and stops over 50 MiB
// (https://claude.com/docs/plugins/pre-submission-checklist.md). The default
// branch of Open-Document-Alliance/pdf-tools-plugin holds the Codex layout,
// about 177 MB with vendored node_modules, so the Claude plugin lives on its own
// orphan branch of that repository, claude-directory, laid out as:
//
//   .claude-plugin/marketplace.json   a Claude Code marketplace with one plugin
//   plugins/pdf-tools/                the plugin (PLUGIN_PATH, permanent)
//   README.md, PROVENANCE.md          generated
//
// Claude Code users add the same branch as a marketplace:
//   /plugin install pdf-tools --marketplace Open-Document-Alliance/pdf-tools-plugin#claude-directory
//
// Usage:
//   node scripts/publish-claude-plugin.mjs <checkout-of-claude-directory> [--push] [--plugin <built-dir>]
//
// Build first with
//   node scripts/build-claude-plugin.mjs --committed-ui --marketplace Open-Document-Alliance/pdf-tools-plugin#claude-directory
//
// It commits when something the plugin ships has changed, or when a build made
// exactly at a release tag carries a version the branch doesn't say yet. Between
// releases the plugin version names the source commit, so every source commit
// changes plugin.json; a commit that changes nothing else would hand the
// directory a new version to scan with nothing new in it. A release is
// different: the branch should say 0.17.0 once 0.17.0 is out, even when the
// shipped files match the build before it. Without --push it reports what would
// change and leaves the checkout as it found it.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_NAME } from "./build-claude-plugin.mjs";
import { derivePluginVersion } from "./plugin-version.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DISTRIBUTION_REPO = "Open-Document-Alliance/pdf-tools-plugin";
export const DIRECTORY_BRANCH = "claude-directory";
export const MARKETPLACE_SOURCE = `${DISTRIBUTION_REPO}#${DIRECTORY_BRANCH}`;
// The directory submission's plugin path. It can't change once submitted.
export const PLUGIN_PATH = `plugins/${PLUGIN_NAME}`;
// The directory validates the branch archive against 50 MiB. The plugin is
// about 7 MB unpacked; refuse well before the limit rather than at it.
const MAX_TREE_BYTES = 40 * 1024 * 1024;

// Files whose only expected change between source commits is the version.
const VERSIONED = Object.freeze({
  [`${PLUGIN_PATH}/.claude-plugin/plugin.json`]: json => ({ ...json, version: null }),
  [`${PLUGIN_PATH}/runtime/payload.json`]: json => ({ ...json, plugin: null }),
});
// Rewritten on every publish; it records the build, not what ships.
const UNSHIPPED = new Set(["PROVENANCE.md"]);

export function marketplaceManifest(plugin) {
  return {
    name: "open-document-alliance",
    owner: { name: "Open Document Alliance", url: "https://www.opendocuments.ai" },
    description: "PDF Tools from the Open Document Alliance.",
    plugins: [
      {
        name: plugin.name,
        source: `./${PLUGIN_PATH}`,
        description: plugin.description,
        category: "productivity",
      },
    ],
  };
}

export function distributionReadme() {
  return [
    "# PDF Tools for Claude",
    "",
    "This branch is the Claude plugin build of [PDF Tools](https://github.com/Open-Document-Alliance/PDF-Tools). It is generated from the source repository; don't edit it here. The default branch of this repository holds the Codex plugin.",
    "",
    "In Claude Code:",
    "",
    "```",
    `/plugin install ${PLUGIN_NAME} --marketplace ${MARKETPLACE_SOURCE}`,
    "```",
    "",
    `The plugin itself, with its own README, is in [\`${PLUGIN_PATH}\`](${PLUGIN_PATH}). PROVENANCE.md names the source commit it was built from.`,
    "",
  ].join("\n");
}

function walk(root, relative = "") {
  const out = [];
  if (!existsSync(path.join(root, relative))) return out;
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (!relative && entry.name === ".git") continue;
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(root, rel));
    else out.push(rel);
  }
  return out.sort();
}

// What the branch ships, ignoring PROVENANCE.md and the version strings: equal
// fingerprints mean a publish would change nothing a user receives.
export function shippedFingerprint(root) {
  const hash = createHash("sha256");
  for (const rel of walk(root)) {
    if (UNSHIPPED.has(rel)) continue;
    let bytes = readFileSync(path.join(root, rel));
    if (VERSIONED[rel]) bytes = Buffer.from(JSON.stringify(VERSIONED[rel](JSON.parse(bytes.toString("utf8")))));
    // Git records the executable bit, so a mode change is a change too.
    const executable = (statSync(path.join(root, rel)).mode & 0o111) !== 0;
    hash.update(`${rel}\0${executable ? "x" : "-"}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

// Whether a publish has anything to give users. `shape` is the build's
// derivePluginVersion shape: only an exact release ("tagged-exact") republishes
// on a version change alone.
export function publishReason({ shippedBefore, shippedAfter, publishedVersion, builtVersion, shape }) {
  if (shippedBefore !== shippedAfter) return "shipped files changed";
  if (shape === "tagged-exact" && publishedVersion !== builtVersion) {
    return `release ${builtVersion} replaces ${publishedVersion ?? "nothing"}`;
  }
  return null;
}

function publishedVersion(checkout) {
  try {
    return JSON.parse(readFileSync(path.join(checkout, PLUGIN_PATH, ".claude-plugin", "plugin.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

function treeBytes(root) {
  return walk(root).reduce((sum, rel) => sum + statSync(path.join(root, rel)).size, 0);
}

export function parsePublishArgs(args) {
  let plugin = path.join(REPO_ROOT, "dist-plugin", `claude-${PLUGIN_NAME}`);
  let push = false;
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--push") push = true;
    else if (arg === "--plugin") {
      plugin = args[index + 1];
      if (!plugin || plugin.startsWith("--")) throw new Error("--plugin needs the built plugin folder");
      index += 1;
    } else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error("usage: publish-claude-plugin.mjs <checkout-of-claude-directory> [--push] [--plugin <built-dir>]");
  return { checkout: path.resolve(positional[0]), plugin: path.resolve(plugin), push };
}

function main() {
  const { checkout, plugin, push } = parsePublishArgs(process.argv.slice(2));
  const git = args => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();

  if (!existsSync(path.join(checkout, ".git"))) throw new Error(`not a git checkout: ${checkout}`);
  const branch = git(["branch", "--show-current"]);
  if (branch !== DIRECTORY_BRANCH) throw new Error(`checkout is on ${branch || "a detached HEAD"}, not ${DIRECTORY_BRANCH}`);
  if (git(["status", "--porcelain"])) throw new Error("the checkout has uncommitted changes; resolve them first");

  const manifestFile = path.join(plugin, ".claude-plugin", "plugin.json");
  if (!existsSync(manifestFile)) throw new Error(`no built plugin at ${plugin}. Run: node scripts/build-claude-plugin.mjs --marketplace ${MARKETPLACE_SOURCE}`);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));

  // Same rule as publish-agent-plugin.mjs: the built version must be the one
  // this tree derives, and it must name a commit, or PROVENANCE.md would claim
  // bytes it can't vouch for.
  const sourceVersion = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
  const expected = derivePluginVersion(sourceVersion, { cwd: REPO_ROOT });
  if (expected.shape === "unavailable") throw new Error("git describe did not run here; a depth-1 clone needs fetch-depth: 0");
  if (expected.shape === "untagged") throw new Error(`no tag is reachable from HEAD (git describe says ${expected.described}); fetch tags first`);
  if (expected.dirty) throw new Error(`this tree has uncommitted changes (git describe says ${expected.described})`);
  if (manifest.version !== expected.version) throw new Error(`built plugin is ${manifest.version} but this tree builds ${expected.version}; rebuild`);

  // The listing README must carry the install line for this branch.
  const readme = readFileSync(path.join(plugin, "README.md"), "utf8");
  if (!readme.includes(`--marketplace ${MARKETPLACE_SOURCE}`)) {
    throw new Error(`the built README has no install line for ${MARKETPLACE_SOURCE}; rebuild with --marketplace ${MARKETPLACE_SOURCE}`);
  }

  const before = shippedFingerprint(checkout);
  const published = publishedVersion(checkout);
  rmSync(path.join(checkout, PLUGIN_PATH), { recursive: true, force: true });
  mkdirSync(path.dirname(path.join(checkout, PLUGIN_PATH)), { recursive: true });
  cpSync(plugin, path.join(checkout, PLUGIN_PATH), { recursive: true });
  mkdirSync(path.join(checkout, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(checkout, ".claude-plugin", "marketplace.json"), `${JSON.stringify(marketplaceManifest(manifest), null, 2)}\n`);
  writeFileSync(path.join(checkout, "README.md"), distributionReadme());
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  writeFileSync(
    path.join(checkout, "PROVENANCE.md"),
    `# Provenance\n\nEverything on this branch is generated. Don't edit it here.\n\n` +
      `| | |\n|---|---|\n` +
      `| Plugin version | \`${manifest.version}\` |\n` +
      `| Built from | [\`${sourceCommit}\`](https://github.com/Open-Document-Alliance/PDF-Tools/commit/${sourceCommit}) |\n` +
      `| Source describes as | \`${expected.described}\` |\n\n` +
      `This file is rewritten only when something the plugin ships changes, or when a new release replaces the version above. The commit above is the source commit the build ran from: the release tag's commit for a release build, otherwise a commit that can be a few commits after the change itself.\n`,
  );

  const restore = () => {
    git(["reset", "--hard"]);
    git(["clean", "-fdq"]);
  };
  const bytes = treeBytes(checkout);
  if (bytes > MAX_TREE_BYTES) {
    restore();
    throw new Error(`the branch would hold ${bytes} bytes, over the ${MAX_TREE_BYTES}-byte guard below the directory's 50 MiB limit`);
  }
  const reason = publishReason({
    shippedBefore: before,
    shippedAfter: shippedFingerprint(checkout),
    publishedVersion: published,
    builtVersion: manifest.version,
    shape: expected.shape,
  });
  if (!reason) {
    restore();
    console.error(`[publish-claude] ${DIRECTORY_BRANCH} already ships what ${manifest.version} ships; nothing to publish.`);
    return;
  }

  git(["add", "-A"]);
  const changed = git(["diff", "--cached", "--name-only"]).split("\n").filter(Boolean);
  console.error(`[publish-claude] ${changed.length} file(s) changed for ${manifest.version} (${reason})`);
  if (!push) {
    restore();
    console.error("[publish-claude] dry run: checkout restored. Re-run with --push to publish.");
    return;
  }
  git(["commit", "-q", "-m", `Publish ${PLUGIN_NAME} ${manifest.version}\n\nGenerated from Open-Document-Alliance/PDF-Tools ${sourceCommit}.\nThis branch is a distribution channel; don't edit it by hand.`]);
  git(["push", "origin", `HEAD:${DIRECTORY_BRANCH}`]);
  console.error(`[publish-claude] published ${manifest.version} to ${DISTRIBUTION_REPO}@${DIRECTORY_BRANCH}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`[publish-claude] ${error.message}`);
    process.exit(1);
  }
}
