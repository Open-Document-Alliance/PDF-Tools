// Loaded with --import: the native canvas binding fails to load, as it does
// in a host that blocks it (Claude Desktop), so renders fall to the system
// renderer or fail.
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === "@napi-rs/canvas" || specifier.includes("@napi-rs/canvas")) {
    throw new Error("Cannot find native binding (blocked for a test)");
  }
  return next(specifier, context);
}`));
