# Vendored font: Noto Sans Regular

`NotoSans-Regular.ttf` is Noto Sans Regular, version 2.015, the hinted TrueType build. It is the member `NotoSans/hinted/ttf/NotoSans-Regular.ttf` of the upstream release archive https://github.com/notofonts/latin-greek-cyrillic/releases/download/NotoSans-v2.015/NotoSans-v2.015.zip, copied unmodified. `OFL.txt` is the licence file from the same archive, also unmodified.

Copyright 2022 The Noto Project Authors. The font is licensed under the SIL Open Font License, Version 1.1 (SPDX `OFL-1.1-no-RFN`), with no Reserved Font Name. The full licence is in `OFL.txt` next to this file.

PDF Tools uses this font in `fill_flat_form`, which embeds a subset of it (only the glyphs a fill needs) into each PDF it writes. The font file, `OFL.txt` and this notice ship together in the MCPB and the share ZIP under `vendor/fonts/`, and each shipped SBOM lists the font as a component.

`vendor/fonts/fonts.provenance.json` in the PDF Tools source repository (https://github.com/Open-Document-Alliance/PDF-Tools) records the source archive, its SHA-256, and the size and SHA-256 of each shipped file. It stays in the repository and is not shipped. The packagers refuse to ship these files if their bytes disagree with that record, and `server/flat-form.js` refuses to load a font whose SHA-256 differs from the one it carries.
