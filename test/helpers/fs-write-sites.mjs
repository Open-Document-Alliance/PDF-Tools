// Finds every call in a module that can change something on disk through
// Node's fs: writing, appending, renaming, copying, removing, truncating,
// linking or changing permissions, ownership or times, plus open() unless its
// flag is a literal read flag. Creating a directory (mkdir, mkdtemp) is not
// listed: it cannot change an existing file. Each site is named by file,
// enclosing function and, inside a tool's switch, its case, so the allowlist
// survives line moves.
//
// The scanner follows fs as a value. Every place a module can get hold of fs
// (an import, a dynamic import, require(), a createRequire require, an alias,
// a destructured method) is tracked, and every use of it must be one the
// scanner can classify: a call of a named fs method, a read of a property
// that cannot write, or an alias it then follows the same way. Any other use
// (fs or one of its write methods passed on as a value, stored in an object or
// array, spread, reached by a computed name, .call/.apply/.bind, a promise
// .then on an fs import, a dynamic import or require of a module named at run
// time, process.binding, getBuiltinModule, another fs library) is reported as
// an escape, which the guard fails on unless it is listed with a reason.
// Names are tracked by name, not by scope, so a shadowing local makes the
// scanner stricter, never looser.
import { parseAst } from "vite";

export const WRITE_METHODS = new Set([
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "rename", "renameSync",
  "copyFile", "copyFileSync", "cp", "cpSync", "createWriteStream", "WriteStream", "unlink", "unlinkSync",
  "rm", "rmSync", "rmdir", "rmdirSync", "truncate", "truncateSync", "ftruncate", "ftruncateSync",
  "symlink", "symlinkSync", "link", "linkSync", "chmod", "chmodSync", "fchmod", "fchmodSync",
  "lchmod", "lchmodSync", "chown", "chownSync", "lchown", "lchownSync", "fchown", "fchownSync",
  "utimes", "utimesSync", "lutimes", "lutimesSync", "futimes", "futimesSync",
  "write", "writeSync", "writev", "writevSync", "open", "openSync",
]);
// A FileHandle opened for reading still changes metadata through these.
const HANDLE_METADATA_METHODS = new Set(["chmod", "chown", "utimes"]);
const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const MODULE_MODULES = new Set(["module", "node:module"]);
const OTHER_FS_LIBRARIES = new Set(["graceful-fs", "fs-extra", "original-fs", "node:original-fs"]);
// Properties of node:module that cannot load a module.
const SAFE_MODULE_PROPERTIES = new Set(["builtinModules", "isBuiltin"]);
const READ_FLAGS = new Set(["r", "rs", "sr"]);
// Injected stand-ins for the fs module (tests pass fakes through them).
const FS_PARAMETERS = new Set(["fsOps", "fileSystem"]);
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
// Wrappers that hand their operand's value straight through.
const TRANSPARENT = new Set(["AwaitExpression", "ChainExpression", "ParenthesizedExpression"]);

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
    const scoped = { ...known, constants: new Map([...known.constants, ...helper.locals]) };
    return isReadOnlyFlag(helper.expression, scoped, depth + 1);
  }
  const name = flag.type === "MemberExpression" && !flag.computed ? flag.property.name : flag.type === "Identifier" ? flag.name : null;
  return name !== null && READ_ONLY_CONSTANTS.has(name);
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
  // const names declared exactly once anywhere in the module, for resolving
  // module specifiers such as `const url = new URL(PATH, import.meta.url).href`.
  const uniqueConsts = new Map();
  const seen = new Map();
  walk(ast, node => {
    if (node.type !== "VariableDeclaration") return;
    for (const declarator of node.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const name = declarator.id.name;
      seen.set(name, (seen.get(name) ?? 0) + 1);
      if (node.kind === "const" && declarator.init) uniqueConsts.set(name, declarator.init);
    }
  });
  for (const [name, count] of seen) if (count !== 1) uniqueConsts.delete(name);
  return { constants, returns, uniqueConsts };
}

function isImportMetaUrl(node) {
  return node?.type === "MemberExpression" && !node.computed && node.property.name === "url"
    && node.object.type === "MetaProperty" && node.object.meta.name === "import" && node.object.property.name === "meta";
}

// The string a module specifier expression always evaluates to, or null.
// Follows string literals, templates with no expressions, consts declared
// once, and `new URL(spec, import.meta.url)` (optionally .href), which yields
// spec relative to the module.
function staticSpecifier(node, known, depth = 0) {
  if (!node || depth > 8) return null;
  const next = expression => staticSpecifier(expression, known, depth + 1);
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  if (node.type === "Identifier" && known.uniqueConsts.has(node.name)) return next(known.uniqueConsts.get(node.name));
  if (node.type === "MemberExpression" && !node.computed && node.property.name === "href") return next(node.object);
  if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "URL"
      && node.arguments.length === 2 && isImportMetaUrl(node.arguments[1])) {
    const spec = next(node.arguments[0]);
    return spec !== null && spec.startsWith(".") ? spec : null;
  }
  return null;
}

// Where an identifier node sits: a reference (a use of its value) or a
// declaration, label or property name.
function isReference(node, parent, key) {
  if (!parent) return true;
  switch (parent.type) {
    case "MemberExpression": return key !== "property" || parent.computed;
    case "Property": return parent.shorthand || (parent.computed && key === "key") || key === "value";
    case "AssignmentExpression": return key !== "left" || parent.left.type !== "Identifier";
    case "MethodDefinition": case "PropertyDefinition": return parent.computed && key === "key";
    case "ImportSpecifier": case "ImportDefaultSpecifier": case "ImportNamespaceSpecifier": return false;
    case "ExportSpecifier": return key === "local";
    case "VariableDeclarator": return key === "init";
    case "LabeledStatement": case "BreakStatement": case "ContinueStatement": return false;
    case "MetaProperty": return false;
    default: return true;
  }
}

// An identifier inside a destructuring pattern, a parameter list or a catch
// clause declares a name rather than using one.
function inPattern(ancestors, node) {
  let child = node;
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const ancestor = ancestors[index];
    if (["ObjectPattern", "ArrayPattern", "RestElement"].includes(ancestor.type)) return true;
    if (ancestor.type === "AssignmentPattern") return ancestor.left === child;
    if (FUNCTION_TYPES.has(ancestor.type)) return ancestor.params.includes(child);
    if (ancestor.type === "CatchClause") return ancestor.param === child;
    if (ancestor.type !== "Property" || ancestors[index - 1]?.type !== "ObjectPattern") return false;
    child = ancestor;
  }
  return false;
}

export function analyzeFsUse(source, file) {
  const ast = parseAst(source);
  const known = moduleKnowledge(ast);
  const parents = new Map();
  walk(ast, (node, ancestors) => {
    const parent = ancestors.at(-1) ?? null;
    let key = null;
    if (parent) {
      for (const [name, value] of Object.entries(parent)) {
        if (value === node || (Array.isArray(value) && value.includes(node))) { key = name; break; }
      }
    }
    if (!parents.has(node)) parents.set(node, { parent, key, ancestors: [...ancestors] });
  });

  const sites = [];
  const escapes = [];
  const handoffs = [];
  // Functions this module defines (by unique name) and relative imports.
  const AMBIGUOUS = Symbol("ambiguous");
  const functions = new Map();
  const define = (name, params) => functions.set(name, functions.has(name) ? AMBIGUOUS : params);
  walk(ast, node => {
    if (node.type === "FunctionDeclaration" && node.id) define(node.id.name, node.params);
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier"
        && (node.init?.type === "FunctionExpression" || node.init?.type === "ArrowFunctionExpression")) define(node.id.name, node.init.params);
  });
  const imports = new Map();
  for (const statement of ast.body) {
    if (statement.type !== "ImportDeclaration" || !String(statement.source.value).startsWith(".")) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier") imports.set(specifier.local.name, { from: statement.source.value, name: specifier.imported.name ?? specifier.imported.value });
    }
  }
  const recorded = new Set();
  const scopeOf = node => {
    const { ancestors } = parents.get(node);
    let scope = "<module>";
    let caseLabel = null;
    for (let index = ancestors.length - 1; index >= 0; index -= 1) {
      const ancestor = ancestors[index];
      if (caseLabel === null && ancestor.type === "SwitchCase" && ancestor.test?.type === "Literal" && typeof ancestor.test.value === "string") {
        caseLabel = ancestor.test.value;
      }
      if (FUNCTION_TYPES.has(ancestor.type)) {
        const name = functionName(ancestor, ancestors[index - 1]);
        if (name) { scope = name; break; }
      }
    }
    return caseLabel ? `${scope}[${caseLabel}]` : scope;
  };
  const escape = (node, what) => escapes.push({ file, scope: scopeOf(node), what });
  const site = (node, call) => {
    if (recorded.has(node)) return;
    recorded.add(node);
    sites.push({ file, scope: scopeOf(node), call });
  };

  // Names bound to each kind of value, discovered as aliases are followed.
  const names = { fs: new Set(), module: new Set(), createRequire: new Set(), require: new Set() };
  const methods = new Map(); // local name -> fs method it is bound to
  const pending = [];
  const bind = (kind, name, method) => {
    if (kind === "method") {
      if (methods.get(name) === method) return;
      methods.set(name, method);
    } else {
      if (names[kind].has(name)) return;
      names[kind].add(name);
    }
    pending.push(name);
  };

  const outerOf = node => {
    let current = node;
    let info = parents.get(current);
    while (info?.parent && TRANSPARENT.has(info.parent.type)) {
      current = info.parent;
      info = parents.get(current);
    }
    return { node: current, parent: info?.parent ?? null, key: info?.key ?? null };
  };

  // Binds a destructuring pattern (or plain name) that receives a value of
  // `kind`. Anything it cannot follow is an escape.
  const bindPattern = (pattern, kind, at) => {
    if (!pattern) return;
    if (pattern.type === "Identifier") return bind(kind, pattern.name);
    if (pattern.type === "AssignmentPattern") return bindPattern(pattern.left, kind, at);
    if (pattern.type !== "ObjectPattern") return escape(at, `${kind} destructured into an array pattern`);
    for (const property of pattern.properties) {
      if (property.type === "RestElement") { escape(at, `rest of ${kind} kept as a value`); continue; }
      const keyName = property.computed ? staticSpecifier(property.key, known) : property.key.name ?? property.key.value;
      if (keyName === null || keyName === undefined) { escape(at, `${kind} destructured by a computed name`); continue; }
      if (kind === "fs") {
        if (keyName === "promises" || keyName === "default") bindPattern(property.value, "fs", at);
        else if (WRITE_METHODS.has(keyName)) {
          const local = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
          if (local.type === "Identifier") bind("method", local.name, keyName);
          else escape(at, `fs.${keyName} destructured into a pattern`);
        }
      } else if (kind === "module") {
        if (keyName === "createRequire") bindPattern(property.value, "createRequire", at);
        else if (!SAFE_MODULE_PROPERTIES.has(keyName)) escape(at, `node:module ${keyName}`);
      } else {
        escape(at, `${kind} destructured`);
      }
    }
  };

  // Classifies one use of an expression whose value is `kind`.
  const classify = (expression, kind, method) => {
    const { node, parent, key } = outerOf(expression);
    if (!parent) return escape(expression, `${kind} at the top of the module`);
    const call = (parent.type === "CallExpression" || parent.type === "NewExpression") && key === "callee";
    const test = (parent.type === "IfStatement" && key === "test")
      || (parent.type === "UnaryExpression" && ["!", "typeof"].includes(parent.operator))
      || (parent.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(parent.operator));
    if (test || (parent.type === "LogicalExpression" && parent.operator === "&&" && key === "left")) return;
    // `a ?? fs`, `cond ? fsOps : fs`: the whole expression carries the value.
    if (parent.type === "LogicalExpression"
        || (parent.type === "ConditionalExpression" && key !== "test")) return classify(parent, kind, method);
    if (parent.type === "VariableDeclarator" && key === "init") {
      if (kind !== "method") return bindPattern(parent.id, kind, node);
      if (parent.id.type === "Identifier") return bind("method", parent.id.name, method);
      return escape(node, `fs.${method} destructured`);
    }
    if (parent.type === "AssignmentExpression" && key === "right") {
      if (parent.left.type === "Identifier") return kind === "method" ? bind("method", parent.left.name, method) : bind(kind, parent.left.name);
      return escape(node, `${kind === "method" ? `fs.${method}` : kind} stored in ${parent.left.type === "MemberExpression" ? "a property" : "a pattern"}`);
    }
    if (parent.type === "AssignmentPattern" && key === "right") {
      if (parent.left.type === "Identifier" && kind === "fs" && FS_PARAMETERS.has(parent.left.name)) return;
      return bindPattern(parent.left, kind, node);
    }
    if (parent.type === "Property" && (key === "value" || parent.shorthand) && kind === "fs" && !parent.computed
        && FS_PARAMETERS.has(parent.key.name ?? parent.key.value) && parents.get(parent)?.parent?.type === "ObjectExpression") return;

    if (kind === "method") {
      if (!call) return escape(node, `fs.${method} used as a value`);
      if ((method === "open" || method === "openSync") && isReadOnlyFlag(parent.arguments[1], known)) return;
      return site(parent, method);
    }
    if (kind === "require") {
      if (call) {
        const target = staticSpecifier(parent.arguments[0], known);
        if (target === null) return escape(node, "require() of a module named at run time");
        if (FS_MODULES.has(target)) return classify(parent, "fs");
        if (MODULE_MODULES.has(target)) return classify(parent, "module");
        if (OTHER_FS_LIBRARIES.has(target)) return escape(node, `require(${JSON.stringify(target)})`);
        return;
      }
      if (parent.type === "MemberExpression" && key === "object" && !parent.computed && parent.property.name === "resolve") return;
      return escape(node, "require used as a value");
    }
    if (kind === "createRequire") {
      if (call) return classify(parent, "require");
      return escape(node, "createRequire used as a value");
    }
    if (parent.type === "MemberExpression" && key === "object") {
      const property = parent.computed ? staticSpecifier(parent.property, known) : parent.property.name;
      if (property === null) return escape(node, `computed member on ${kind}`);
      if (["then", "catch", "finally"].includes(property)) return escape(node, `${kind} import passed to .${property}`);
      if (kind === "module") {
        if (property === "createRequire") return classify(parent, "createRequire");
        if (SAFE_MODULE_PROPERTIES.has(property)) return;
        return escape(node, `node:module ${property}`);
      }
      // kind === "fs"
      if (property === "promises" || property === "default") return classify(parent, "fs");
      if (WRITE_METHODS.has(property)) return classify(parent, "method", property);
      return;
    }
    // Handed to a function: follow it into that function's parameter, here
    // or (for an imported function) in the module it comes from.
    if (parent.type === "CallExpression" && key === "arguments" && kind === "fs" && parent.callee.type === "Identifier") {
      const index = parent.arguments.indexOf(node);
      const callee = parent.callee.name;
      const local = functions.get(callee);
      if (local && local !== AMBIGUOUS) {
        const param = local[index];
        if (param && param.type !== "RestElement") return bindPattern(param, "fs", node);
      } else if (imports.has(callee)) {
        handoffs.push({ file, scope: scopeOf(node), from: imports.get(callee).from, name: imports.get(callee).name, index });
        return;
      }
      return escape(node, `fs passed to ${callee}() argument ${index}`);
    }
    return escape(node, `${kind} passed on as a value`);
  };

  // Seed: injected fs parameters, the CommonJS require, and imports.
  for (const name of FS_PARAMETERS) bind("fs", name);
  bind("require", "require");
  for (const statement of ast.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const from = statement.source.value;
    if (OTHER_FS_LIBRARIES.has(from)) escape(statement, `imports ${from}`);
    if (FS_MODULES.has(from)) {
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ImportSpecifier") { bind("fs", specifier.local.name); continue; }
        const imported = specifier.imported.name ?? specifier.imported.value;
        if (imported === "promises" || imported === "default") bind("fs", specifier.local.name);
        else if (WRITE_METHODS.has(imported)) bind("method", specifier.local.name, imported);
      }
    }
    if (MODULE_MODULES.has(from)) {
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ImportSpecifier") { bind("module", specifier.local.name); continue; }
        const imported = specifier.imported.name ?? specifier.imported.value;
        if (imported === "createRequire") bind("createRequire", specifier.local.name);
        else if (!SAFE_MODULE_PROPERTIES.has(imported)) escape(statement, `node:module ${imported}`);
      }
    }
  }
  if (ast.body.some(statement => statement.type === "ExportAllDeclaration" && FS_MODULES.has(statement.source?.value))) {
    escape(ast, "re-exports fs");
  }

  // Seed: dynamic imports, process.binding and getBuiltinModule anywhere.
  walk(ast, node => {
    if (node.type === "ImportExpression") {
      const target = staticSpecifier(node.source, known);
      if (target === null) escape(node, "import() of a module named at run time");
      else if (FS_MODULES.has(target)) classify(node, "fs");
      else if (MODULE_MODULES.has(target)) classify(node, "module");
      else if (OTHER_FS_LIBRARIES.has(target)) escape(node, `import(${JSON.stringify(target)})`);
    }
    if (node.type === "MemberExpression") {
      const property = node.computed ? staticSpecifier(node.property, known) : node.property.name;
      // options.fsOps: an injected fs reached through an object.
      if (FS_PARAMETERS.has(property)) classify(node, "fs");
      if (property === "getBuiltinModule") escape(node, "getBuiltinModule");
      const onProcess = rootName(node.object) === "process" || (node.object.type === "MemberExpression" && !node.object.computed && node.object.property.name === "process");
      if (["binding", "_linkedBinding"].includes(property) && onProcess) escape(node, `process.${property}`);
    }
    // Destructured from process, or named any other way.
    if (node.type === "Identifier" && node.name === "getBuiltinModule" && parents.get(node).parent?.type !== "MemberExpression") {
      escape(node, "getBuiltinModule");
    }
  });

  // Follow every reference of every tracked name until nothing new is bound.
  const references = new Map();
  walk(ast, (node, ancestors) => {
    if (node.type !== "Identifier") return;
    const { parent, key } = parents.get(node);
    if (!isReference(node, parent, key) || inPattern(ancestors, node)) return;
    if (!references.has(node.name)) references.set(node.name, []);
    references.get(node.name).push(node);
  });
  const classified = new Set();
  while (pending.length > 0) {
    const name = pending.shift();
    for (const reference of references.get(name) ?? []) {
      for (const kind of ["fs", "module", "createRequire", "require"]) {
        const tag = `${kind}:${reference.start}`;
        if (names[kind].has(name) && !classified.has(tag)) { classified.add(tag); classify(reference, kind); }
      }
      const tag = `method:${methods.get(name)}:${reference.start}`;
      if (methods.has(name) && !classified.has(tag)) { classified.add(tag); classify(reference, "method", methods.get(name)); }
    }
  }
  // A FileHandle opened for reading can still change metadata, wherever the
  // handle went. Calls on fs itself were classified above.
  walk(ast, node => {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return;
    const property = node.callee.computed ? staticSpecifier(node.callee.property, known) : node.callee.property.name;
    if (!HANDLE_METADATA_METHODS.has(property)) return;
    const root = rootName(node.callee.object);
    if (root === null || !names.fs.has(root)) site(node, `handle.${property}`);
  });
  return { sites, escapes, handoffs };
}

// Whether the function `name` exported by this module takes parameter `index`
// under a name the scanner tracks as fs (fsOps, fileSystem), so that what it
// does with it is scanned in this module.
export function takesFsParameter(source, name, index) {
  const ast = parseAst(source);
  let params = null;
  let count = 0;
  walk(ast, node => {
    if (node.type === "FunctionDeclaration" && node.id?.name === name) { params = node.params; count += 1; }
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.id.name === name
        && (node.init?.type === "FunctionExpression" || node.init?.type === "ArrowFunctionExpression")) { params = node.init.params; count += 1; }
  });
  if (count !== 1) return false;
  const param = params[index];
  const local = param?.type === "AssignmentPattern" ? param.left : param;
  return local?.type === "Identifier" && FS_PARAMETERS.has(local.name);
}

export function fsWriteSites(source, file) {
  return analyzeFsUse(source, file).sites;
}

export function fsEscapes(source, file) {
  return analyzeFsUse(source, file).escapes;
}

// Every local module the server can load: each .js in server/, and every
// relative module they import, statically, with import() of a specifier the
// scanner can resolve (a literal, a const, or new URL(spec, import.meta.url)),
// or name with new URL(spec, import.meta.url) (worker threads, runtimes),
// followed to the end. Paths are relative to `root`.
export async function serverModuleGraph(root, { readFile, exists, readdir }) {
  const pathModule = await import("node:path");
  const list = readdir ?? (await import("node:fs/promises")).readdir;
  const seen = new Set();
  const queue = (await list(pathModule.join(root, "server")))
    .filter(file => /\.(m|c)?js$/.test(file)).map(file => `server/${file}`);
  while (queue.length > 0) {
    const relative = queue.shift();
    if (seen.has(relative)) continue;
    seen.add(relative);
    const source = await readFile(pathModule.join(root, relative));
    const ast = parseAst(source);
    const known = moduleKnowledge(ast);
    const specifiers = [];
    walk(ast, node => {
      if ((node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration")
          && node.source?.type === "Literal") specifiers.push(node.source.value);
      if (node.type === "ImportExpression") specifiers.push(staticSpecifier(node.source, known));
      if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "URL") {
        const spec = staticSpecifier(node, known);
        if (spec !== null && /\.(m|c)?js$/.test(spec)) specifiers.push(spec);
      }
    });
    for (const specifier of specifiers) {
      if (typeof specifier !== "string" || !specifier.startsWith(".")) continue;
      const target = pathModule.normalize(pathModule.join(pathModule.dirname(relative), specifier));
      if (await exists(pathModule.join(root, target))) queue.push(target);
    }
  }
  return [...seen].sort();
}
