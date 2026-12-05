# Third-party code in @pdf-lib/fontkit

PDF Tools uses `@pdf-lib/fontkit` 1.1.1 to embed the Noto Sans font in `fill_flat_form`. The package declares the MIT licence but ships no licence text. Its `dist/fontkit.umd.js`, the build Node loads, is a single file that also carries the code of the packages listed below. The MCPB ships only this build. The share package installs the npm package with npm, which also brings its other three builds; they come from the same source and build configuration, and the two ES builds leave pako out. This directory holds the licence text for each part.

The list comes from rebuilding that file from its source: https://github.com/Hopding/fontkit at commit 72b8e42bd6a398d496a63a6d483eabeed43861fb, with the repository's own lockfile and build configuration, gives a file byte-identical to the published one, and the build's module list names every package it bundles (238 modules). `vendor/fontkit-bundle/bundle.provenance.json` in the PDF Tools source repository (https://github.com/Open-Document-Alliance/PDF-Tools) records the steps, the bundle's SHA-256, each package's registry integrity, and the size and SHA-256 of every file here. It stays in the repository and is not shipped. The packagers refuse to ship these files if their bytes disagree with that record. The MCPB packager also checks the bundle's own bytes against it, and the share packager checks that its lockfile pins the package by the integrity the record names.

| Component | Declared licence | Role | Licence text |
| --- | --- | --- | --- |
| @pdf-lib/fontkit 1.1.1 | MIT | the package itself (its own source, src/) | `licenses/@pdf-lib__fontkit@1.1.1.upstream-foliojs-fontkit.txt` |
| base64-js 1.3.1 | MIT | bundled package | `licenses/base64-js@1.3.1.txt` |
| ieee754 1.1.13 | BSD-3-Clause | bundled package | `licenses/ieee754@1.1.13.txt` |
| buffer 5.6.0 | MIT | bundled package | `licenses/buffer@5.6.0.txt` |
| rollup-plugin-node-builtins 2.1.2 | ISC | bundled package | `licenses/SPDX-ISC.txt`, `licenses/string_decoder@0.10.31.txt` |
| rollup-plugin-node-globals 1.4.0 | MIT | bundled package | `licenses/SPDX-MIT.txt` |
| process-es6 0.11.6 | MIT | bundled package | `licenses/process-es6@0.11.6.txt` |
| string_decoder 0.10.31 | MIT | bundled package | `licenses/string_decoder@0.10.31.txt` |
| safer-buffer 2.1.2 | MIT | bundled package | `licenses/safer-buffer@2.1.2.txt` |
| iconv-lite 0.4.24 | MIT | bundled package | `licenses/iconv-lite@0.4.24.txt` |
| @pdf-lib/restructure 0.0.1 | MIT | bundled package | `licenses/@pdf-lib__restructure@0.0.1.upstream-devongovett-restructure.txt` |
| object-keys 1.1.1 | MIT | bundled package | `licenses/object-keys@1.1.1.txt` |
| is-arguments 1.0.4 | MIT | bundled package | `licenses/is-arguments@1.0.4.txt` |
| define-properties 1.1.3 | MIT | bundled package | `licenses/define-properties@1.1.3.txt` |
| function-bind 1.1.1 | MIT | bundled package | `licenses/function-bind@1.1.1.txt` |
| has-symbols 1.0.1 | MIT | bundled package | `licenses/has-symbols@1.0.1.txt` |
| es-abstract 1.17.5 | MIT | bundled package | `licenses/es-abstract@1.17.5.txt` |
| object-is 1.1.2 | MIT | bundled package | `licenses/object-is@1.1.2.txt` |
| has 1.0.3 | MIT | bundled package | `licenses/has@1.0.3.txt` |
| is-regex 1.0.5 | MIT | bundled package | `licenses/is-regex@1.0.5.txt` |
| regexp.prototype.flags 1.3.0 | MIT | bundled package | `licenses/regexp.prototype.flags@1.3.0.txt` |
| is-date-object 1.0.2 | MIT | bundled package | `licenses/is-date-object@1.0.2.txt` |
| deep-equal 1.1.1 | MIT | bundled package | `licenses/deep-equal@1.1.1.txt` |
| tiny-inflate 1.0.2 | MIT | bundled package | `licenses/tiny-inflate@1.0.2.upstream-devongovett-tiny-inflate.txt` |
| unicode-trie 0.3.1 | MIT | bundled package | `licenses/unicode-trie@0.3.1.upstream-devongovett-unicode-trie.txt` |
| pako 1.0.11 | (MIT AND Zlib) | bundled package | `licenses/pako@1.0.11.txt`, `licenses/pako@1.0.11.zlib-notice.txt` |
| base64-arraybuffer 0.1.5 | MIT | bundled package | `licenses/base64-arraybuffer@0.1.5.txt` |
| @pdf-lib/unicode-properties 0.0.1 | MIT | bundled package | `licenses/@pdf-lib__unicode-properties@0.0.1.txt` |
| dfa 1.2.0 | MIT | bundled package | `licenses/SPDX-MIT.txt` |
| clone 1.0.4 | MIT | bundled package | `licenses/clone@1.0.4.txt` |
| tiny-inflate 1.0.3 | MIT | bundled package | `licenses/tiny-inflate@1.0.3.txt` |
| @pdf-lib/brotli 0.0.0 | MIT (concluded: MIT AND Apache-2.0) | bundled package | `licenses/SPDX-MIT.txt`, `licenses/SPDX-Apache-2.0.txt` |
| base64-js 1.3.0 | MIT | bundled package | `licenses/base64-js@1.3.0.txt` |
| @rollup/plugin-commonjs 11.1.0 | MIT | build tool: its CommonJS helper module is emitted into the bundle | `licenses/@rollup__plugin-commonjs@11.1.0.txt` |
| @babel/helpers 7.9.6 | MIT | build tool: its helpers are inlined into the bundle (babelHelpers: inline) | `licenses/@babel__helpers@7.9.6.txt` |

Where a package's own licence text is missing or does not cover all of its code:

- **@pdf-lib/fontkit 1.1.1:** the package and its repository (github.com/Hopding/fontkit) carry no licence text; this is the LICENSE of the fontkit repository it was forked from.
- **rollup-plugin-node-builtins 2.1.2:** its only licence file, `src/es6/zlib-lib/LICENSE` (in the package and its repository), covers a zlib port that is not bundled. The bundled Node-derived polyfills share the Joyent, Inc. and other Node contributors MIT text, kept in its util polyfill's code and shipped here as string_decoder's licence; the standard ISC text is included for the package's declared licence.
- **rollup-plugin-node-globals 1.4.0:** neither the package nor its repository carries a licence text; the standard MIT text is included for the declared licence.
- **@pdf-lib/restructure 0.0.1:** the package and its fork's repository (github.com/Hopding/restructure) carry no licence text; this is the LICENSE of the repository it was forked from.
- **tiny-inflate 1.0.2:** this version ships no licence text (1.0.3, also bundled, does); this is its repository's LICENSE.
- **unicode-trie 0.3.1:** the package ships no licence text; this is its repository's LICENSE.
- **dfa 1.2.0:** neither the package nor its repository carries a licence text; the standard MIT text is included for the declared licence.
- **@pdf-lib/brotli 0.0.0:** neither the package nor its repository (or the brotli.js repository it was forked from) carries a licence text. It declares MIT, but its decoder files keep the notice 'Copyright 2013 Google Inc. All Rights Reserved. Licensed under the Apache License, Version 2.0', so the standard MIT and Apache-2.0 texts are both included, and the bill of materials records its licence as MIT AND Apache-2.0.

- **pako 1.0.11:** it declares (MIT AND Zlib), and its LICENSE covers the MIT part. Its zlib port keeps the zlib notice in its source files, though only 2 of the 11 bundled zlib files carry it in the bundle, so that notice, taken from pako's own `lib/zlib/deflate.js`, ships as the Zlib text.

A file named `SPDX-<id>.txt` is the standard text from the SPDX License List 3.29.0, included because the package names that licence without shipping its text; it carries no copyright line of that package's authors.
