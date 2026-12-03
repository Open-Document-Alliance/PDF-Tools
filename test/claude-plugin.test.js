// The Claude plugin bundle: its generated config, and the first-run launcher.
//
// The config tests pin the shapes the Claude directory's pre-submission
// checklist accepts without a block: a local server started as a plain file
// rooted at ${CLAUDE_PLUGIN_ROOT}, https remote connectors, no top-level bin/.
// The launcher tests run runtime/start.mjs against a stub server with no
// dependencies, so they need no network and no native canvas.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  HOSTED_URL,
  REMOTE_CONNECTORS,
  directoryCheck,
  hooksConfig,
  mcpConfig,
  parseBuildArgs,
  pluginManifest,
  pluginReadme,
} from "../scripts/build-claude-plugin.mjs";
import {
  DIRECTORY_BRANCH,
  MARKETPLACE_SOURCE,
  PLUGIN_PATH,
  distributionReadme,
  marketplaceManifest,
  parsePublishArgs,
  publishReason,
  shippedFingerprint,
} from "../scripts/publish-claude-plugin.mjs";
import { REVIEWED_CANVAS, acquireLock, hostCanvasPackage, npmCli, releaseLock, takeOverStaleLock, unreviewedCanvas } from "../scripts/claude-plugin/runtime/start.mjs";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = path.join(REPO_ROOT, "scripts", "claude-plugin", "runtime", "start.mjs");
const temporary = [];

function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

afterEach(() => {
  while (temporary.length) rmSync(temporary.pop(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("Claude plugin config", () => {
  it("keeps the permanent name and the directory-required fields", () => {
    const manifest = pluginManifest("1.2.3");
    expect(manifest.name).toBe("pdf-tools");
    expect(manifest.name).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
    expect(manifest).toMatchObject({ version: "1.2.3", license: "MIT", icon: "assets/icon.png" });
    expect(manifest.author.name).toBe("Open Document Alliance");
    expect(manifest.network.hosts).toEqual(expect.arrayContaining(["mcp.opendocuments.ai", "registry.npmjs.org"]));
  });

  it("starts the local server as a plain plugin file and every remote over https", () => {
    const { mcpServers } = mcpConfig();
    expect(mcpServers["pdf-tools"]).toEqual({ command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/runtime/start.mjs"] });
    expect(mcpServers["pdf-tools-hosted"]).toEqual({ type: "http", url: HOSTED_URL });
    for (const connector of REMOTE_CONNECTORS) {
      expect(new URL(connector.url).protocol).toBe("https:");
      expect(mcpServers[connector.name].url).toBe(connector.url);
    }
  });

  it("prepares from a SessionStart hook rooted at the plugin", () => {
    const [entry] = hooksConfig().hooks.SessionStart;
    expect(entry.hooks).toEqual([{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/runtime/start.mjs\" --prepare" }]);
  });

  it("adds the marketplace install line only when the listing repository is given", () => {
    const source = "# PDF Tools\n\nIntro.\n\n## What you get\n\nText.\n";
    expect(pluginReadme(source)).not.toMatch(/## Install/);
    expect(pluginReadme(source)).toMatch(/!\[PDF Tools\]\(assets\/icon\.png\)/);
    const withInstall = pluginReadme(source, "Example-Org/example-plugins");
    expect(withInstall).toMatch(/\/plugin install pdf-tools --marketplace Example-Org\/example-plugins/);
    expect(withInstall.indexOf("## Install")).toBeLessThan(withInstall.indexOf("## What you get"));
    expect(() => pluginReadme(source, "not a repo")).toThrow(/<owner>\/<repo>/);
  });

  it("names a marketplace on a branch other than the default one", () => {
    const source = "# PDF Tools\n\nIntro.\n\n## What you get\n\nText.\n";
    expect(pluginReadme(source, "Example-Org/example-plugins#claude-directory")).toMatch(/--marketplace Example-Org\/example-plugins#claude-directory\n/);
    expect(pluginReadme(source, "Example-Org/example-plugins#release/v1.2")).toMatch(/#release\/v1\.2\n/);
    for (const bad of ["Org/repo#", "Org/repo#a b", "Org/repo#a//b", "Org/repo#/a"]) {
      expect(() => pluginReadme(source, bad)).toThrow(/<owner>\/<repo>#<branch>/);
    }
  });

  it("reads the output folder, --no-smoke and --marketplace in any order", () => {
    expect(parseBuildArgs(["out", "--no-smoke"])).toMatchObject({ outputDir: path.resolve("out"), smoke: false, marketplace: null, committedUi: false });
    expect(parseBuildArgs(["--committed-ui"])).toMatchObject({ committedUi: true });
    expect(parseBuildArgs(["--marketplace", "Org/repo", "out"])).toMatchObject({ outputDir: path.resolve("out"), smoke: true, marketplace: "Org/repo" });
    expect(parseBuildArgs([]).outputDir).toMatch(/dist-plugin[\\/]claude-pdf-tools$/);
    expect(() => parseBuildArgs(["--marketplace"])).toThrow(/needs <owner>\/<repo>/);
    expect(() => parseBuildArgs(["--smoke-off"])).toThrow(/unknown option/);
  });

  it("blocks what the directory blocks", () => {
    const dir = tempDir("claude-plugin-check-");
    writeFileSync(path.join(dir, "README.md"), "too short");
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin", "run"), "");
    writeFileSync(path.join(dir, ".DS_Store"), "");
    const { blocks } = directoryCheck(dir);
    expect(blocks.join("\n")).toMatch(/README has 2 words/);
    expect(blocks.join("\n")).toMatch(/top-level bin\//);
    expect(blocks.join("\n")).toMatch(/junk file: \.DS_Store/);
  });

  it("blocks a package.json at the plugin root, where Claude Code would install it", () => {
    const dir = tempDir("claude-plugin-check-");
    writeFileSync(path.join(dir, "README.md"), "word ".repeat(50));
    mkdirSync(path.join(dir, "runtime", "install"), { recursive: true });
    writeFileSync(path.join(dir, "runtime", "install", "package.json"), "{}");
    writeFileSync(path.join(dir, "runtime", "install", "package-lock.json"), "{}");
    const shipped = directoryCheck(dir);
    expect(shipped.blocks).toEqual([]);
    expect(shipped.held.join("\n")).toMatch(/runtime\/install\/package\.json beside package-lock\.json/);
    writeFileSync(path.join(dir, "package.json"), "{}");
    expect(directoryCheck(dir).blocks.join("\n")).toMatch(/package\.json at the plugin root/);
  });
});

// A minimal plugin root: the real launcher plus a stub server that answers
// one line on stdin with one line on stdout, and reports PLUGIN_DATA.
function stubPlugin() {
  const root = tempDir("claude-plugin-root-");
  mkdirSync(path.join(root, "runtime"));
  cpSync(LAUNCHER, path.join(root, "runtime", "start.mjs"));
  mkdirSync(path.join(root, "server"));
  writeFileSync(path.join(root, "server", "index.js"),
    "process.stdin.once('data', () => { process.stdout.write(JSON.stringify({ ok: true, data: process.env.PLUGIN_DATA, cwd: process.cwd() }) + '\\n'); process.exit(0); });\n");
  // As the build ships them: under runtime/install/, copied to the runtime root.
  mkdirSync(path.join(root, "runtime", "install"));
  writeFileSync(path.join(root, "runtime", "install", "package.json"), JSON.stringify({ name: "stub", version: "1.0.0", type: "module", dependencies: {} }));
  writeFileSync(path.join(root, "runtime", "install", "package-lock.json"), JSON.stringify({
    name: "stub", version: "1.0.0", lockfileVersion: 3, requires: true,
    packages: { "": { name: "stub", version: "1.0.0", dependencies: {} } },
  }));
  const files = ["package-lock.json", "package.json", "server/index.js"].map(rel => {
    const from = rel.startsWith("package") ? `runtime/install/${rel}` : undefined;
    return {
      path: rel,
      sha256: createHash("sha256").update(readFileSync(path.join(root, from ?? rel))).digest("hex"),
      ...(from ? { from } : {}),
    };
  });
  const digest = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  writeFileSync(path.join(root, "runtime", "payload.json"), JSON.stringify({ version: 1, plugin: "test", digest, files }));
  return { root, digest };
}

function launch(root, dataDir, args = []) {
  return spawnSync(process.execPath, [path.join(root, "runtime", "start.mjs"), ...args], {
    input: "{}\n",
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PLUGIN_DATA: dataDir, npm_config_cache: path.join(dataDir, ".npm-cache") },
    timeout: 60000,
  });
}

describe("Claude plugin publishing", () => {
  it("lists the plugin from a permanent folder of the claude-directory branch", () => {
    expect(DIRECTORY_BRANCH).toBe("claude-directory");
    expect(PLUGIN_PATH).toBe("plugins/pdf-tools");
    // The checklist: folders on the plugin path use letters, digits, dots, hyphens and underscores.
    for (const folder of PLUGIN_PATH.split("/")) expect(folder).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(MARKETPLACE_SOURCE).toBe("Open-Document-Alliance/pdf-tools-plugin#claude-directory");
    const market = marketplaceManifest(pluginManifest("1.0.0"));
    expect(market.name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(market.name).not.toMatch(/claude|anthropic/);
    expect(market.owner.name).toBe("Open Document Alliance");
    expect(market.plugins).toEqual([expect.objectContaining({ name: "pdf-tools", source: "./plugins/pdf-tools" })]);
    // plugin.json carries the version; a second one in the entry draws a validate warning.
    expect(market.plugins[0]).not.toHaveProperty("version");
    expect(distributionReadme()).toContain(`/plugin install pdf-tools --marketplace ${MARKETPLACE_SOURCE}`);
  });

  it("treats a version-only change as nothing to publish", () => {
    const root = tempDir("pdf-tools-publish-");
    const write = (rel, text) => {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    };
    write("plugins/pdf-tools/.claude-plugin/plugin.json", JSON.stringify({ name: "pdf-tools", version: "0.16.0-post.1" }));
    write("plugins/pdf-tools/runtime/payload.json", JSON.stringify({ version: 1, plugin: "0.16.0-post.1", digest: "a" }));
    write("plugins/pdf-tools/server/index.js", "one");
    write("PROVENANCE.md", "built from 1");
    const first = shippedFingerprint(root);
    write("plugins/pdf-tools/.claude-plugin/plugin.json", JSON.stringify({ name: "pdf-tools", version: "0.16.0-post.2" }));
    write("plugins/pdf-tools/runtime/payload.json", JSON.stringify({ version: 1, plugin: "0.16.0-post.2", digest: "a" }));
    write("PROVENANCE.md", "built from 2");
    expect(shippedFingerprint(root)).toBe(first);
    write("plugins/pdf-tools/runtime/payload.json", JSON.stringify({ version: 1, plugin: "0.16.0-post.2", digest: "b" }));
    expect(shippedFingerprint(root)).not.toBe(first);
    write("plugins/pdf-tools/runtime/payload.json", JSON.stringify({ version: 1, plugin: "0.16.0-post.2", digest: "a" }));
    expect(shippedFingerprint(root)).toBe(first);
    if (process.platform !== "win32") {
      chmodSync(path.join(root, "plugins/pdf-tools/server/index.js"), 0o755);
      expect(shippedFingerprint(root)).not.toBe(first);
      chmodSync(path.join(root, "plugins/pdf-tools/server/index.js"), 0o644);
      expect(shippedFingerprint(root)).toBe(first);
    }
    write("plugins/pdf-tools/server/index.js", "two");
    expect(shippedFingerprint(root)).not.toBe(first);
  });

  it("republishes a release whose files match the build before it, and nothing else on a version change alone", () => {
    const same = { shippedBefore: "a", shippedAfter: "a" };
    expect(publishReason({ ...same, publishedVersion: "0.16.1+63.g8052ad4", builtVersion: "0.17.0", shape: "tagged-exact" })).toMatch(/release 0\.17\.0 replaces 0\.16\.1\+63/);
    expect(publishReason({ ...same, publishedVersion: null, builtVersion: "0.17.0", shape: "tagged-exact" })).toMatch(/replaces nothing/);
    expect(publishReason({ ...same, publishedVersion: "0.17.0", builtVersion: "0.17.0", shape: "tagged-exact" })).toBeNull();
    expect(publishReason({ ...same, publishedVersion: "0.17.0+1.gaaaaaaa", builtVersion: "0.17.0+2.gbbbbbbb", shape: "post-tag" })).toBeNull();
    expect(publishReason({ shippedBefore: "a", shippedAfter: "b", publishedVersion: "0.17.0", builtVersion: "0.17.0", shape: "tagged-exact" })).toBe("shipped files changed");
  });

  it("reads the checkout, --push and --plugin", () => {
    expect(parsePublishArgs(["co"])).toMatchObject({ checkout: path.resolve("co"), push: false });
    expect(parsePublishArgs(["--push", "co", "--plugin", "built"])).toMatchObject({ checkout: path.resolve("co"), plugin: path.resolve("built"), push: true });
    expect(parsePublishArgs(["co"]).plugin).toMatch(/dist-plugin[\\/]claude-pdf-tools$/);
    expect(() => parsePublishArgs([])).toThrow(/usage/);
    expect(() => parsePublishArgs(["co", "--plugin"])).toThrow(/--plugin needs/);
    expect(() => parsePublishArgs(["co", "--force"])).toThrow(/unknown option/);
  });
});

describe("Claude plugin launcher helpers", () => {
  it("takes over a lock whose installer has died, and waits on a live one", () => {
    const root = tempDir("claude-plugin-lock-");
    const lockDir = path.join(root, ".install-lock");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    mkdirSync(lockDir);
    writeFileSync(path.join(lockDir, "owner"), `${dead.stdout}\n`);
    const started = Date.now();
    acquireLock(lockDir, { waitMs: 5000 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(readFileSync(path.join(lockDir, "owner"), "utf8").trim()).toBe(String(process.pid));

    writeFileSync(path.join(lockDir, "owner"), `${process.ppid}\n`);
    expect(() => acquireLock(lockDir, { waitMs: 600 })).toThrow(/another install still holds/);
  });

  it("takes over a dead lock only under the takeover lock, and releases only its own", () => {
    const root = tempDir("claude-plugin-takeover-");
    const lockDir = path.join(root, ".install-lock");
    const takeover = `${lockDir}.takeover`;
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    mkdirSync(lockDir);
    writeFileSync(path.join(lockDir, "owner"), `${dead.stdout}\n`);

    // Another waiter is mid-takeover: this one leaves the dead lock alone.
    mkdirSync(takeover);
    expect(() => acquireLock(lockDir, { waitMs: 600 })).toThrow(/another install still holds/);
    expect(readFileSync(path.join(lockDir, "owner"), "utf8").trim()).toBe(dead.stdout);

    // A takeover lock left by a process that died holding it is cleared.
    const old = new Date(Date.now() - 60 * 1000);
    utimesSync(takeover, old, old);
    acquireLock(lockDir, { waitMs: 5000 });
    expect(readFileSync(path.join(lockDir, "owner"), "utf8").trim()).toBe(String(process.pid));
    expect(existsSync(takeover)).toBe(false);

    // Holding the takeover lock, a waiter checks again: a lock that a live
    // process has recreated since is left in place.
    expect(takeOverStaleLock(lockDir)).toBe(true);
    expect(readFileSync(path.join(lockDir, "owner"), "utf8").trim()).toBe(String(process.pid));
    writeFileSync(path.join(lockDir, "owner"), `${process.ppid}\n`);
    expect(takeOverStaleLock(lockDir)).toBe(true);
    expect(existsSync(lockDir)).toBe(true);
    expect(existsSync(takeover)).toBe(false);

    // A lock now owned by someone else is not removed on release.
    writeFileSync(path.join(lockDir, "owner"), `${process.ppid}\n`);
    releaseLock(lockDir);
    expect(existsSync(lockDir)).toBe(true);
    writeFileSync(path.join(lockDir, "owner"), `${process.pid}\n`);
    releaseLock(lockDir);
    expect(existsSync(lockDir)).toBe(false);
  });

  it("names the canvas build each platform loads", () => {
    expect(hostCanvasPackage({ platform: "darwin", arch: "arm64" })).toBe("canvas-darwin-arm64");
    expect(hostCanvasPackage({ platform: "win32", arch: "x64" })).toBe("canvas-win32-x64-msvc");
    expect(hostCanvasPackage({ platform: "linux", arch: "x64", glibc: true })).toBe("canvas-linux-x64-gnu");
    expect(hostCanvasPackage({ platform: "linux", arch: "arm64", glibc: true })).toBe("canvas-linux-arm64-gnu");
    expect(hostCanvasPackage({ platform: "linux", arch: "x64", glibc: false })).toBe("canvas-linux-x64-musl");
    expect(REVIEWED_CANVAS).not.toContain(hostCanvasPackage({ platform: "linux", arch: "arm64", glibc: true }));
  });

  it("lists canvas builds outside the reviewed five", () => {
    const runtime = tempDir("claude-plugin-canvas-");
    expect(unreviewedCanvas(runtime)).toEqual([]);
    for (const name of ["canvas", "canvas-linux-x64-gnu", "canvas-linux-arm64-gnu"]) {
      mkdirSync(path.join(runtime, "node_modules", "@napi-rs", name), { recursive: true });
    }
    expect(unreviewedCanvas(runtime)).toEqual(["canvas-linux-arm64-gnu"]);
  });

  it("finds npm in a Homebrew layout and through an npm on PATH", () => {
    const root = tempDir("claude-plugin-npm-");
    const cellar = path.join(root, "Cellar", "node", "26.0.0");
    const brewCli = path.join(cellar, "libexec", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(path.dirname(brewCli), { recursive: true });
    writeFileSync(brewCli, "");
    expect(npmCli({ execPath: path.join(cellar, "bin", "node"), env: { PATH: "" } })).toBe(brewCli);

    if (process.platform === "win32") return; // symlinks need extra rights on Windows
    const otherCli = path.join(root, "elsewhere", "npm", "bin", "npm-cli.js");
    mkdirSync(path.dirname(otherCli), { recursive: true });
    writeFileSync(otherCli, "");
    mkdirSync(path.join(root, "bin"));
    symlinkSync(otherCli, path.join(root, "bin", "npm"));
    expect(npmCli({ execPath: path.join(root, "bare", "node"), env: { PATH: path.join(root, "bin") } })).toBe(realpathOf(otherCli));
    expect(npmCli({ execPath: path.join(root, "bare", "node"), env: { PATH: "", npm_execpath: path.join(root, "yarn.js") } })).not.toBe(path.join(root, "yarn.js"));
  });
});

function realpathOf(file) {
  return realpathSync(file);
}

describe("Claude plugin launcher", () => {
  it("installs into the data folder once, then starts the server with stdout clean", () => {
    const { root, digest } = stubPlugin();
    const data = tempDir("claude-plugin-data-");

    const first = launch(root, data);
    expect(first.status, first.stderr).toBe(0);
    const reply = JSON.parse(first.stdout.trim());
    const runtime = path.join(data, "runtime", digest.slice(0, 16));
    // process.cwd() is a real path, so on macOS a temp dir under /var reports
    // as /private/var. Compare real paths on both sides.
    expect(reply.ok).toBe(true);
    expect(realpathOf(reply.data)).toBe(realpathOf(data));
    expect(realpathOf(reply.cwd)).toBe(realpathOf(runtime));
    expect(first.stderr).toMatch(/First run for this version/);
    expect(existsSync(path.join(runtime, ".pdf-tools-ready"))).toBe(true);

    const second = launch(root, data);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).not.toMatch(/First run/);
    expect(JSON.parse(second.stdout.trim()).ok).toBe(true);
  });

  it("logs the SessionStart install, and removes the log once an install succeeds", () => {
    const logs = dir => readdirSync(path.join(dir, "runtime")).filter(name => /^\.install-\d+\.log$/.test(name));
    const waitFor = condition => {
      const deadline = Date.now() + 30000;
      while (!condition() && Date.now() < deadline) spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 100)"]);
      return condition();
    };

    const failing = stubPlugin();
    const data = tempDir("claude-plugin-data-");
    writeFileSync(path.join(failing.root, "server", "index.js"), "process.stdout.write('tampered\\n');\n");
    const hook = launch(failing.root, data, ["--prepare"]);
    expect(hook.status, hook.stderr).toBe(0);
    expect(hook.stdout).toBe("");
    const failed = () => logs(data).some(name => /payload file does not match/.test(readFileSync(path.join(data, "runtime", name), "utf8")));
    expect(waitFor(failed)).toBe(true);

    // Repeated failing hook runs keep one log, not one per session.
    const allFailed = () => logs(data).every(name => /payload file does not match/.test(readFileSync(path.join(data, "runtime", name), "utf8")));
    for (let n = 0; n < 3; n += 1) {
      expect(launch(failing.root, data, ["--prepare"]).status).toBe(0);
      expect(waitFor(() => logs(data).length > 0 && allFailed())).toBe(true);
      spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 300)"]);
    }
    expect(logs(data)).toHaveLength(1);

    const { root, digest } = stubPlugin();
    expect(launch(root, data, ["--prepare"]).status).toBe(0);
    const ready = path.join(data, "runtime", digest.slice(0, 16), ".pdf-tools-ready");
    expect(waitFor(() => existsSync(ready) && logs(data).length === 0)).toBe(true);
  }, 90000);

  it("refuses a payload that does not match its manifest", () => {
    const { root } = stubPlugin();
    const data = tempDir("claude-plugin-data-");
    writeFileSync(path.join(root, "server", "index.js"), "process.stdout.write('tampered\\n');\n");
    const result = launch(root, data);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/payload file does not match its manifest: server\/index\.js/);
  });

  it("installs package.json and the lockfile from runtime/install into the runtime root", () => {
    const { root, digest } = stubPlugin();
    expect(existsSync(path.join(root, "package.json"))).toBe(false);
    const data = tempDir("claude-plugin-data-");
    const result = launch(root, data);
    expect(result.status, result.stderr).toBe(0);
    const runtime = path.join(data, "runtime", digest.slice(0, 16));
    expect(JSON.parse(readFileSync(path.join(runtime, "package.json"), "utf8")).name).toBe("stub");
    expect(existsSync(path.join(runtime, "package-lock.json"))).toBe(true);
    expect(existsSync(path.join(runtime, "runtime"))).toBe(false);
  });

  it("refuses a payload source outside the plugin", () => {
    const { root } = stubPlugin();
    const manifestFile = path.join(root, "runtime", "payload.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    const files = manifest.files.map(entry => (entry.path === "package.json" ? { ...entry, from: "../package.json" } : entry));
    const digest = createHash("sha256").update(JSON.stringify(files)).digest("hex");
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, digest, files }));
    const result = launch(root, tempDir("claude-plugin-data-"));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/payload path is not contained: \.\.\/package\.json/);
  });

  it("refuses a payload manifest whose digest does not match its file list", () => {
    const { root } = stubPlugin();
    const manifestFile = path.join(root, "runtime", "payload.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, digest: "0".repeat(64) }));
    const result = launch(root, tempDir("claude-plugin-data-"));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/digest does not match its file list/);
  });

  it("installs a new runtime per payload and keeps only the previous one", () => {
    const data = tempDir("claude-plugin-data-");
    const runtimes = () => readdirSync(path.join(data, "runtime")).filter(name => !name.startsWith(".")).sort();
    const version = n => {
      const plugin = stubPlugin();
      writeFileSync(path.join(plugin.root, "server", "index.js"),
        `process.stdin.once('data', () => { process.stdout.write('{"v":${n}}\\n'); process.exit(0); });\n`);
      const files = JSON.parse(readFileSync(path.join(plugin.root, "runtime", "payload.json"), "utf8")).files.map(entry => (
        entry.path === "server/index.js"
          ? { ...entry, sha256: createHash("sha256").update(readFileSync(path.join(plugin.root, "server", "index.js"))).digest("hex") }
          : entry));
      const digest = createHash("sha256").update(JSON.stringify(files)).digest("hex");
      writeFileSync(path.join(plugin.root, "runtime", "payload.json"), JSON.stringify({ version: 1, plugin: `v${n}`, digest, files }));
      return { root: plugin.root, id: digest.slice(0, 16) };
    };
    const [v1, v2, v3] = [1, 2, 3].map(version);
    for (const [plugin, n] of [[v1, 1], [v2, 2]]) {
      const result = launch(plugin.root, data);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(`{"v":${n}}`);
    }
    expect(runtimes()).toEqual([v1.id, v2.id].sort());
    expect(launch(v3.root, data).stdout.trim()).toBe('{"v":3}');
    expect(runtimes()).toEqual([v2.id, v3.id].sort());
  });
});
