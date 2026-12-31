/**
 * Why a hosted tool call failed, in a form that is safe for application logs.
 *
 * An unexpected failure inside a tool is answered INTERNAL_ERROR, and the
 * parser error behind it is never shown, because its message can echo document
 * content. That also hid every cause from the operators: the tool runs in an
 * isolated child whose stderr is dropped on purpose (isolated-tool.mjs), so the
 * old stderr line never reached the hosted logs.
 *
 * A cause is three fields, each built only from code, never from the document:
 *
 * - `error`: the class of the error, from its constructor's name.
 * - `reason`: an internal reason code, from the error's own code when it is an
 *   upper-case identifier, or from a fixed classification here.
 * - `at`: the top stack frame that is a file in this repository, as
 *   `server/x.js:123`, and `dep`: the package of the top frame when that frame
 *   is a dependency. A path is kept only when it names a file that exists, so
 *   a message that imitates a stack frame cannot carry text through it.
 *
 * Messages, arguments, URLs, file names and document text are never read into
 * a cause, except to match a message against a fixed pattern that yields a
 * fixed reason code.
 */
import { existsSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const IN_REPO_FILE = /^(?:remote|server)\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js)$/;
const CLASS_NAME = /^[A-Z][A-Za-z0-9]{0,47}$/;
const REASON_CODE = /^[A-Z][A-Z0-9_]{1,47}$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/;
const FRAME_LOCATION = /\(?((?:file:\/\/)?\/[^():]+):(\d{1,7}):\d{1,7}\)?$/;
const NONE = "none";

/** The key a failed result carries its cause under; stripped before the result leaves the server. */
export const CAUSE_KEY = "_pdf_tools_cause";

const fileCache = new Map();
function isRealFile(path) {
  if (!fileCache.has(path)) {
    let real = false;
    try { real = existsSync(path) && statSync(path).isFile(); } catch { real = false; }
    if (fileCache.size < 512) fileCache.set(path, real);
    return real;
  }
  return fileCache.get(path);
}

function className(error) {
  let name;
  try { name = error?.constructor?.name; } catch { name = undefined; }
  return typeof name === "string" && CLASS_NAME.test(name) ? name : "Error";
}

function reasonCode(error) {
  let code;
  try { code = error?.code; } catch { code = undefined; }
  if (typeof code === "string" && REASON_CODE.test(code)) return code;
  let message = "";
  try { message = typeof error?.message === "string" ? error.message : ""; } catch { message = ""; }
  if (error instanceof RangeError && /Maximum call stack size exceeded/.test(message)) return "STACK_OVERFLOW";
  if (error instanceof RangeError && /Invalid (?:array|typed array|string) length/.test(message)) return "INVALID_LENGTH";
  if (error instanceof TypeError && /Cannot read properties of (?:undefined|null)/.test(message)) return "NULL_PROPERTY_READ";
  if (error instanceof TypeError && /is not a function/.test(message)) return "NOT_A_FUNCTION";
  return "UNCLASSIFIED";
}

/** Frame lines only, with the header (class and message) removed so a message cannot pose as a frame. */
function frameLines(error) {
  let stack = "";
  try { stack = typeof error?.stack === "string" ? error.stack : ""; } catch { stack = ""; }
  if (!stack) return [];
  let header = "";
  try { header = String(error); } catch { header = ""; }
  // V8 writes the header as String(error) when the error is created. If the
  // message was changed later the header no longer matches; then only lines
  // after the last line that looks like message text are trusted.
  const body = header && stack.startsWith(header) ? stack.slice(header.length) : stack;
  const lines = body.split("\n");
  const frames = [];
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!/^ {4}at /.test(line)) {
      if (frames.length || line.trim()) break;
      continue;
    }
    frames.unshift(line);
  }
  return frames.slice(0, 64);
}

function framePath(line) {
  const match = FRAME_LOCATION.exec(line.trim());
  if (!match) return null;
  let path = match[1];
  if (path.startsWith("file://")) {
    try { path = fileURLToPath(path); } catch { return null; }
  }
  return { path, line: match[2] };
}

function packageOf(path) {
  const parts = path.split(sep);
  const index = parts.lastIndexOf("node_modules");
  if (index === -1 || index + 1 >= parts.length) return null;
  const scoped = parts[index + 1].startsWith("@");
  const name = scoped ? `${parts[index + 1]}/${parts[index + 2] ?? ""}` : parts[index + 1];
  if (!PACKAGE_NAME.test(name)) return null;
  const root = join(parts.slice(0, index + 1).join(sep) || sep, ...name.split("/"));
  return isRealFile(join(root, "package.json")) ? name : null;
}

/** The top in-repository frame as `server/x.js:123`, and the package of the top frame if it is a dependency. */
function locate(error) {
  let at = NONE;
  let dep = NONE;
  let first = true;
  for (const line of frameLines(error)) {
    const frame = framePath(line);
    if (!frame) { first = false; continue; }
    if (frame.path.includes(`${sep}node_modules${sep}`)) {
      if (first) dep = packageOf(frame.path) ?? NONE;
      first = false;
      continue;
    }
    first = false;
    const rel = relative(REPO_ROOT, frame.path).split(sep).join("/");
    if (!IN_REPO_FILE.test(rel) || rel.includes("..") || !isRealFile(join(REPO_ROOT, rel))) continue;
    at = `${rel}:${frame.line}`;
    break;
  }
  return { at, dep };
}

/** A cause for an error thrown inside a tool. Never throws. */
export function describeError(error) {
  try {
    return { error: className(error), reason: reasonCode(error), ...locate(error) };
  } catch {
    return { error: "Error", reason: "UNCLASSIFIED", at: NONE, dep: NONE };
  }
}

/** A cause for a failure with no error object, such as a child that exited. */
export function describeEvent(reason) {
  return { error: NONE, reason: REASON_CODE.test(reason) ? reason : "UNCLASSIFIED", at: NONE, dep: NONE };
}

/** Attach a cause to a failed result, for the parent's call line. */
export function withCause(result, cause) {
  if (result && typeof result === "object" && cause) result[CAUSE_KEY] = cause;
  return result;
}

/** Remove the cause from a result before it leaves the server, and return it. */
export function takeCause(result) {
  if (!result || typeof result !== "object" || !Object.hasOwn(result, CAUSE_KEY)) return null;
  const cause = result[CAUSE_KEY];
  delete result[CAUSE_KEY];
  return cause;
}

/**
 * The call-line fields for a cause. Every value is re-checked against its
 * pattern here, so a cause that crossed a process boundary cannot add text.
 */
export function causeFields(cause) {
  if (!cause || typeof cause !== "object") return "";
  const error = cause.error === NONE || CLASS_NAME.test(String(cause.error)) ? String(cause.error) : "Error";
  const reason = REASON_CODE.test(String(cause.reason)) ? String(cause.reason) : "UNCLASSIFIED";
  const at = cause.at === NONE || /^(?:remote|server)\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js):\d{1,7}$/.test(String(cause.at)) && !String(cause.at).includes("..") ? String(cause.at) : NONE;
  const dep = cause.dep === NONE || PACKAGE_NAME.test(String(cause.dep)) ? String(cause.dep ?? NONE) : NONE;
  return ` error=${error} reason=${reason} at=${at} dep=${dep}`;
}

export const testing = { REPO_ROOT, frameLines, locate };
