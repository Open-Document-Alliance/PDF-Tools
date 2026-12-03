# Claude plugin

`node scripts/build-claude-plugin.mjs` builds `dist-plugin/claude-pdf-tools/`: one Claude plugin that gives each Claude surface the right PDF Tools.

| Surface | What loads |
| --- | --- |
| claude.ai and the Claude apps (chat) | The hosted connector `pdf-tools-hosted` (`https://mcp.opendocuments.ai/mcp`) and the skills. Chat ignores local servers and hooks. |
| Claude Code, and Cowork on the user's computer | The local server `pdf-tools`, the hosted connector, the SessionStart hook, and the skills. |

The `pdf-tools` skill routes between the two: local files go to the local server, chat attachments to the hosted connector, and a local file is never sent to the hosted connector unless the user asks.

## Why the bundle has no node_modules

The Claude directory stops validating a repository over 50 MiB as a GitHub archive and holds non-text binaries for a reviewer. The Agent Plugins bundle (`npm run build:plugin`) vendors the production graph with five native canvas builds, about 177 MB. So this bundle ships the same first-party files the MCPB ships (`copyRuntimeSource` in `scripts/build-mcpb.mjs`) plus `package.json` and `package-lock.json`, about 7 MB and 80 files. Those two ship under `runtime/install/`, not at the plugin root: Claude Code runs its own `npm install` for a root `package.json`, which would fetch every canvas build outside the launcher's checks, and it warns when that file and the lockfile disagree. `runtime/start.mjs` copies them to the root of its install folder and stays the only installer.

`runtime/start.mjs` installs the locked graph on first run:

1. The build writes `runtime/payload.json`, the SHA-256 of every payload file, and a digest of that list.
2. On start, the launcher looks for `${CLAUDE_PLUGIN_DATA}/runtime/<digest16>/.pdf-tools-ready`.
3. If it is missing, the launcher starts a detached installer (`start.mjs --prepare-now`) and waits for it. The installer takes a lock, copies the payload into a staging folder, verifies every hash, runs `npm ci --omit=dev --ignore-scripts` through `node npm-cli.js` (no shell), checks the canvas build (below), marks it ready, renames it into place, and deletes older runtimes. Being detached, it finishes even if the host stops the launcher at its MCP startup timeout. A lock whose installer has died is taken over at once, under a short second lock so that two waiting launchers cannot both take it over. A waiter otherwise waits as long as a live installer may hold the lock (30 minutes), and an installer releases only a lock it still owns.
4. It then starts `server/index.js` from that folder with `PLUGIN_DATA` set to the plugin data folder, so the existing folder-boundary and private-workspace logic applies unchanged.

npm installs only the host's own `@napi-rs/canvas` build from the lockfile, so the bundle does not carry every binary. The launcher installs only where the build this machine loads is one of the five the Canvas archive policy in `docs/MAINTAINERS.md` reviews (macOS arm64 and x64, Linux x64 glibc, Windows arm64 and x64), the same platforms the MCPB ships. On any other platform the install stops before downloading, with a message naming the build. npm also fetches the musl build on Linux x64; it is never loaded on a glibc host, and the installer deletes it along with any other unreviewed canvas build. Widening that list is a change to the policy first, then to `REVIEWED_CANVAS` in `start.mjs`.

The SessionStart hook runs `start.mjs --prepare`, which starts the install in a detached process and returns at once, so the first PDF tool call usually finds the runtime ready. Its output goes to `runtime/.install-<pid>.log` in the plugin data folder, named after the installer. The installer removes it on success. A failed install's log stays until the next hook run or successful install, so repeated failures leave one log. Measured on a Linux x64 host on 2026-11-25: a cold-cache install took 2.6 s and pulled about 43 MB. A home connection will take longer. If the first start outlasts the host's MCP startup timeout, reconnecting from `/mcp` after the install finishes works.

## Checks

- `node scripts/build-claude-plugin.mjs` fails on any directory-checklist block it can see (junk files, Windows-invalid names, files over 5 MiB, a top-level `bin/`, a README under 40 words). It lists the items a reviewer will hold, then smoke-tests a first-run install and `tools/list` against an empty data folder.
- `claude plugin validate dist-plugin/claude-pdf-tools` must print `✔ Validation passed` with no plugin directory warnings.
- `test/claude-plugin.test.js` pins the generated config and exercises the launcher's install, reuse, upgrade and tamper paths offline.

Items the directory holds for a reviewer, all expected: `server/index.js`, `server/layout-extraction.js` and `dist-ui/index.html` exceed 256 KiB, `vendor/qpdf-wasm/runtime/qpdf.wasm` is a binary, and dependencies install from a lockfile.

## Adding a remote connector

Remote connectors come from `REMOTE_CONNECTORS` in `scripts/build-claude-plugin.mjs`. Another connector is one more entry there, with its host added to `network.hosts`, a README line, and a routing row in the `pdf-tools` skill.

## Where it's published

The directory checks a plugin's tracked branch as GitHub archives it and stops over 50 MiB. The default branch of `Open-Document-Alliance/pdf-tools-plugin` holds the Codex plugin with vendored dependencies (177 MB), so the Claude plugin is published to its own orphan branch of that repository, `claude-directory`:

| Path on `claude-directory` | What it is |
| --- | --- |
| `.claude-plugin/marketplace.json` | A Claude Code marketplace, `open-document-alliance`, with the one plugin |
| `plugins/pdf-tools/` | The plugin. This is the directory submission's plugin path, and it can't change once submitted |
| `README.md`, `PROVENANCE.md` | Generated. PROVENANCE.md names the source commit |

Claude Code users install it with `/plugin install pdf-tools --marketplace Open-Document-Alliance/pdf-tools-plugin#claude-directory`. The directory submission uses repository `Open-Document-Alliance/pdf-tools-plugin`, plugin path `plugins/pdf-tools` and branch `claude-directory`.

To publish by hand:

```
node scripts/build-claude-plugin.mjs --committed-ui --marketplace Open-Document-Alliance/pdf-tools-plugin#claude-directory
node scripts/publish-claude-plugin.mjs <checkout-of-claude-directory> --push
```

The pdf-tools-plugin repository runs the same two steps hourly from the latest PDF-Tools release tag (`vX.Y.Z`), never from master, so only released code reaches the branch. `--committed-ui` ships the committed viewer bundle rather than rebuilding it, so the published bytes are exactly what the named commit holds and a stale bundle can't leave the tree dirty. `publish-claude-plugin.mjs` refuses a build whose version this tree doesn't derive, a dirty source tree, a checkout on another branch, and a README without that install line. It commits when something the plugin ships changes, or when a build made exactly at a release tag carries a version the branch doesn't say yet, so the branch says `0.17.0` once 0.17.0 is out even if the files match the build before it. Between releases the version names the source commit, so a version change alone publishes nothing there: a commit that changed only `plugin.json` would give the directory a new version to scan with nothing new in it. The plugin's `name` (`pdf-tools`) is permanent once submitted, and the portal takes the icon only on the first save.
