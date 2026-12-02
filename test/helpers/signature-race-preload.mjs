// Loaded into a test server with --import: the first time the server reads
// PDF_TOOLS_TEST_RACE_FILE, it then writes PDF_TOOLS_TEST_RACE_CONTENT there,
// as if something else saved that file between the server's read and its
// write.
import fs from "node:fs/promises";

const file = process.env.PDF_TOOLS_TEST_RACE_FILE;
const content = process.env.PDF_TOOLS_TEST_RACE_CONTENT;
if (file && content !== undefined) {
  const original = fs.readFile;
  let raced = false;
  fs.readFile = async (target, ...rest) => {
    try {
      return await original(target, ...rest);
    } finally {
      if (!raced && target === file) {
        raced = true;
        await fs.writeFile(file, content);
      }
    }
  };
}
