// Loaded into a test server with --import: the Nth time the atomic writer
// publishes a transaction journal (PDF_TOOLS_TEST_FAULT_JOURNAL_RENAME), the
// rename fails with EPERM, and every unlink of PDF_TOOLS_TEST_FAULT_FILE fails
// with EBUSY, so the writer can neither finish nor undo its write.
import fs from "node:fs/promises";
import path from "node:path";

const file = process.env.PDF_TOOLS_TEST_FAULT_FILE;
const nth = Number(process.env.PDF_TOOLS_TEST_FAULT_JOURNAL_RENAME);
if (file && Number.isInteger(nth)) {
  let renames = 0;
  const { rename, unlink } = fs;
  fs.rename = async (from, to, ...rest) => {
    if (typeof from === "string" && /-transaction\.json\.candidate-/.test(from) && /-transaction\.json$/.test(String(to)) && ++renames === nth) {
      throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
    }
    return rename(from, to, ...rest);
  };
  fs.unlink = async (target, ...rest) => {
    if (typeof target === "string" && path.resolve(target) === path.resolve(file)) {
      throw Object.assign(new Error("EBUSY: injected"), { code: "EBUSY" });
    }
    return unlink(target, ...rest);
  };
}

// PDF_TOOLS_TEST_FAULT_COMMITTED_RENAME=1: the first time the writer renames
// a committed journal into place, the rename happens and then reports EIO,
// as a disk error after the fact would.
if (process.env.PDF_TOOLS_TEST_FAULT_COMMITTED_RENAME === "1") {
  let faulted = false;
  const { rename, readFile } = fs;
  fs.rename = async (from, to, ...rest) => {
    const result = await rename(from, to, ...rest);
    if (!faulted && /-transaction\.json$/.test(String(to)) && (await readFile(to, "utf8")).includes('"state":"committed"')) {
      faulted = true;
      throw Object.assign(new Error("EIO: injected after the rename"), { code: "EIO" });
    }
    return result;
  };
}
