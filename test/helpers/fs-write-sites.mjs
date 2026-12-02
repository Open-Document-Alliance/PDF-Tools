// Finds every call in a module that can change something on disk through
// Node's fs: writing, appending, renaming, copying, removing, truncating,
// linking or changing permissions, plus open() unless its flag is a literal
// read flag. Creating a directory (mkdir, mkdtemp) is not listed: it cannot
// change an existing file. Each site is named by file, enclosing function and,
// inside a tool's switch, its case, so the allowlist survives line moves.
import { parseAst } from "vite";

export const WRITE_METHODS = new Set([
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "rename", "renameSync",
  "copyFile", "copyFileSync", "cp", "cpSync", "createWriteStream", "unlink", "unlinkSync",
  "rm", "rmSync", "rmdir", "rmdirSync", "truncate", "truncateSync", "ftruncate", "ftruncateSync",
  "symlink", "symlinkSync", "link", "linkSync", "chmod", "chmodSync", "fchmod", "fchmodSync",
  "lchmod", "chown", "chownSync", "lchown", "fchown", "utimes", "utimesSync", "lutimes", "futimes",
  "write", "writeSync", "writev", "writevSync", "open", "openSync",
]);
const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const READ_FLAGS = new Set(["r", "rs", "sr"]);
// Injected stand-ins for the fs module (tests pass fakes through them).
const FS_PARAMETERS = new Set(["fsOps", "fileSystem"]);

function walk(node, visit, ancestors = []) {
  if (!node || typeof node.type !== "string") return;
  visit(node, ancestors);
  ancestors.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "start" || key === "end") continue;
    if (Array.isArray(value)) for (const child of value) walk(child, visit, ancestors);
    else if (value && typeof value.type === "string") walk(value, visit, ancestors);
  }
  ancestors.pop();
}

function functionName(node, parent) {
  if (node.id?.name) return node.id.name;
  if (parent?.type === "VariableDeclarator" && parent.id?.type === "Identifier") return parent.id.name;
  if ((parent?.type === "Property" || parent?.type === "MethodDefinition") && parent.key) {
    return parent.key.name ?? parent.key.value ?? null;
  }
  if (parent?.type === "AssignmentExpression" && parent.left?.type === "Identifier") return parent.left.name;
  return null;
}

function rootName(expression) {
  let node = expression;
  while (node?.type === "MemberExpression") node = node.object;
  return node?.type === "Identifier" ? node.name : null;
}

const READ_ONLY_CONSTANTS = new Set(["O_RDONLY", "O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY", "O_CLOEXEC", "O_NOATIME", "O_NOCTTY"]);

// A flag is read-only when it is a literal read flag, or built with | only
// from O_* constants that cannot open for writing. Anything else (a variable,
// a write constant) counts as a write.
// Module-level constants and single-return helper functions are followed, so
// `const READ = O_RDONLY | O_NOFOLLOW` and `flags(constants)` resolve too.
function isReadOnlyFlag(flag, known, depth = 0) {
  if (!flag) return true; // open(path) defaults to "r"
  if (depth > 8) return false;
  const next = expression => isReadOnlyFlag(expression, known, depth + 1);
  if (flag.type === "Literal") return typeof flag.value === "string" ? READ_FLAGS.has(flag.value) : flag.value === 0;
  if (flag.type === "BinaryExpression" && flag.operator === "|") return next(flag.left) && next(flag.right);
  if (flag.type === "ConditionalExpression") return next(flag.consequent) && next(flag.alternate);
  if (flag.type === "LogicalExpression") return next(flag.left) && next(flag.right);
  if (flag.type === "Identifier" && known.constants.has(flag.name)) return next(known.constants.get(flag.name));
  if (flag.type === "CallExpression" && flag.callee.type === "Identifier" && known.returns.has(flag.callee.name)) {
    const helper = known.returns.get(flag.callee.name);
    const scoped = { constants: new Map([...known.constants, ...helper.locals]), returns: known.returns };
    return isReadOnlyFlag(helper.expression, scoped, depth + 1);
  }
  const name = flag.type === "MemberExpression" && !flag.computed ? flag.property.name : flag.type === "Identifier" ? flag.name : null;
  return name !== null && READ_ONLY_CONSTANTS.has(name);
}

function isReadOnlyOpen(call, known) {
  return isReadOnlyFlag(call.arguments[1], known);
}

function moduleKnowledge(ast) {
  const constants = new Map();
  const returns = new Map();
  for (const statement of ast.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "VariableDeclaration" && declaration.kind === "const") {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type === "Identifier" && declarator.init) constants.set(declarator.id.name, declarator.init);
      }
    }
    // A helper made of const declarations and one final return.
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      const body = declaration.body.body;
      const last = body.at(-1);
      const locals = new Map();
      const simple = last?.type === "ReturnStatement" && body.slice(0, -1).every(statement => {
        if (statement.type !== "VariableDeclaration" || statement.kind !== "const") return false;
        for (const declarator of statement.declarations) {
          if (declarator.id.type !== "Identifier" || !declarator.init) return false;
          locals.set(declarator.id.name, declarator.init);
        }
        return true;
      });
      if (simple) returns.set(declaration.id.name, { expression: last.argument, locals });
    }
  }
  return { constants, returns };
}

function isFsModuleImport(node) {
  const target = node?.type === "AwaitExpression" ? node.argument : node;
  return target?.type === "ImportExpression" && target.source?.type === "Literal" && FS_MODULES.has(target.source.value);
}

export function fsWriteSites(source, file) {
  const ast = parseAst(source);
  const known = moduleKnowledge(ast);
  const fsNames = new Set(FS_PARAMETERS);
  const directNames = new Map(); // local name -> fs method name
  for (const statement of ast.body) {
    if (statement.type !== "ImportDeclaration" || !FS_MODULES.has(statement.source.value)) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier") {
        const imported = specifier.imported.name ?? specifier.imported.value;
        if (imported === "promises") fsNames.add(specifier.local.name);
        else if (WRITE_METHODS.has(imported)) directNames.set(specifier.local.name, imported);
      } else {
        fsNames.add(specifier.local.name);
      }
    }
  }
  // Aliases: const fsp = fs.promises; const { rm } = fs; await import("node:fs/promises").
  walk(ast, node => {
    if (node.type !== "VariableDeclarator" || !node.init) return;
    const init = node.init;
    const fromFs = isFsModuleImport(init) || (init.type === "Identifier" && fsNames.has(init.name))
      || (init.type === "MemberExpression" && fsNames.has(rootName(init)));
    if (!fromFs) return;
    if (node.id.type === "Identifier") fsNames.add(node.id.name);
    if (node.id.type === "ObjectPattern") {
      for (const property of node.id.properties) {
        const key = property.key?.name ?? property.key?.value;
        const local = property.value?.type === "Identifier" ? property.value.name : null;
        if (!local) continue;
        if (key === "promises") fsNames.add(local);
        else if (WRITE_METHODS.has(key)) directNames.set(local, key);
      }
    }
  });
  const sites = [];
  walk(ast, (node, ancestors) => {
    if (node.type !== "CallExpression") return;
    let method = null;
    if (node.callee.type === "MemberExpression" && !node.callee.computed && WRITE_METHODS.has(node.callee.property.name)
        && fsNames.has(rootName(node.callee.object) ?? rootName(node.callee))) {
      method = node.callee.property.name;
    } else if (node.callee.type === "Identifier" && directNames.has(node.callee.name)) {
      method = directNames.get(node.callee.name);
    }
    if (!method) return;
    if ((method === "open" || method === "openSync") && isReadOnlyOpen(node, known)) return;
    let scope = "<module>";
    let caseLabel = null;
    for (let index = ancestors.length - 1; index >= 0; index -= 1) {
      const ancestor = ancestors[index];
      if (caseLabel === null && ancestor.type === "SwitchCase" && ancestor.test?.type === "Literal" && typeof ancestor.test.value === "string") {
        caseLabel = ancestor.test.value;
      }
      if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(ancestor.type)) {
        const name = functionName(ancestor, ancestors[index - 1]);
        if (name) { scope = name; break; }
      }
    }
    sites.push({ file, scope: caseLabel ? `${scope}[${caseLabel}]` : scope, call: method });
  });
  return sites;
}
