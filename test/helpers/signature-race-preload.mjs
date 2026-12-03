// Loaded into a test server with --import. It writes
// PDF_TOOLS_TEST_RACE_CONTENT to PDF_TOOLS_TEST_RACE_FILE once, as if
// something else saved that file while the server was working:
// - PDF_TOOLS_TEST_RACE_WHEN=after-first-read (the default): right after the
//   server first reads that file;
// - PDF_TOOLS_TEST_RACE_WHEN=before-first-write: just before the server first
//   writes, renames, links or opens for writing anything in that file's
//   folder, which is after every read it made to decide what to do.
import fs from "node:fs/promises";
import path from "node:path";

const file = process.env.PDF_TOOLS_TEST_RACE_FILE;
const content = process.env.PDF_TOOLS_TEST_RACE_CONTENT;
const when = process.env.PDF_TOOLS_TEST_RACE_WHEN ?? "after-first-read";
if (file && content !== undefined) {
  const original = { readFile: fs.readFile, writeFile: fs.writeFile, open: fs.open, rename: fs.rename, link: fs.link };
  const folder = path.dirname(file);
  let raced = false;
  const race = async () => {
    if (raced) return;
    raced = true;
    await original.writeFile(file, content);
  };
  if (when === "after-first-read") {
    fs.readFile = async (target, ...rest) => {
      try {
        return await original.readFile(target, ...rest);
      } finally {
        if (target === file) await race();
      }
    };
  } else if (when === "before-first-write") {
    const inFolder = target => typeof target === "string" && path.resolve(target).startsWith(`${folder}${path.sep}`);
    for (const name of ["writeFile", "rename", "link"]) {
      fs[name] = async (target, ...rest) => {
        if (inFolder(target)) await race();
        return original[name](target, ...rest);
      };
    }
    fs.open = async (target, flags = "r", ...rest) => {
      if (inFolder(target) && flags !== "r" && typeof flags === "string") await race();
      return original.open(target, flags, ...rest);
    };
  }
}
