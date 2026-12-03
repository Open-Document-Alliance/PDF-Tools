// Finds every call in a module that can change something on disk through
// Node's fs: writing, appending, renaming, copying, removing, truncating,
// linking or changing permissions, ownership or times; open() unless its flag
// is a read flag; and readFile, readFileSync, createReadStream and ReadStream
// given a flag that writes. Creating a directory (mkdir, mkdtemp) is not
// listed: it cannot change an existing file. Each site is named by file,
// enclosing function and, inside a tool's switch, its case, so the allowlist
// survives line moves.
//
// The scanner follows fs as a value. Every place a module can get hold of fs
// (an import, a re-export, a dynamic import, require(), a createRequire
// require, an alias, a destructured method, a class field) is tracked, and
// every use of it must be one the scanner can classify: a call of a named fs
// method, a read of a property that cannot write, or an alias, a local
// function's parameter or an imported function's fsOps/fileSystem parameter
// that it then follows. Any other use (fs or a write method passed on, stored,
// spread, reached by a computed name, .call/.apply/.bind, a promise .then on
// an fs import, a dynamic import or require of a module named at run time, a
// computed member of process, process.binding, getBuiltinModule, eval,
// Function, another fs library) is reported as an escape, which the guard
// fails on unless it is listed with a reason. A read-only open flag counts
// only when it is a literal or built from fs.constants.
//
// What it does not cover, by design: builtins other than fs that can write a
// file (process.report, v8.writeHeapSnapshot, node:sqlite), code run in a
// worker or child process from a string, metadata changed through a
// FileHandle method reached other than by name, CommonJS module.require (the
// server is ES modules), native addons and third-party packages. Names are
// tracked by name, not by scope, so a shadowing local makes the scanner
// stricter, never looser.
import { parseAst } from "vite";

export const WRITE_METHODS = new Set([
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "rename", "renameSync",
  "copyFile", "copyFileSync", "cp", "cpSync", "createWriteStream", "WriteStream", "unlink", "unlinkSync",
  "rm", "rmSync", "rmdir", "rmdirSync", "truncate", "truncateSync", "ftruncate", "ftruncateSync",
  "symlink", "symlinkSync", "link", "linkSync", "chmod", "chmodSync", "fchmod", "fchmodSync",
  "lchmod", "lchmodSync", "chown", "chownSync", "lchown", "lchownSync", "fchown", "fchownSync",
  "utimes", "utimesSync", "lutimes", "lutimesSync", "futimes", "futimesSync",
  "write", "writeSync", "writev", "writevSync", "open", "openSync",
  "FileWriteStream", "Utf8Stream",
]);
// Read methods that write when given a write flag in their options.
const FLAG_METHODS = new Set(["readFile", "readFileSync", "createReadStream", "ReadStream"]);
const TRACKED_METHODS = new Set([...WRITE_METHODS, ...FLAG_METHODS]);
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

// A flag is read-only when it is a literal read flag, or built with |, ?: and
// ?? only from read-only O_* constants of fs.constants. Anything else (a
// variable, a write constant, an O_ name that is not fs's) counts as a write.
// Consts declared once in the module and single-return helper functions are
// followed, with the helper's parameters bound to the call's arguments, so
// `const READ = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW` and
// `flags(constants)` resolve too.
function isReadOnlyFlag(flag, ctx, env = new Map(), depth = 0) {
  if (!flag) return true; // open(path) defaults to "r"
  if (depth > 12) return false;
  const next = (expression, scope = env) => isReadOnlyFlag(expression, ctx, scope, depth + 1);
  if (flag.type === "Literal") return typeof flag.value === "string" ? READ_FLAGS.has(flag.value) : flag.value === 0;
  if (flag.type === "BinaryExpression" && flag.operator === "|") return next(flag.left) && next(flag.right);
  if (flag.type === "ConditionalExpression") return next(flag.consequent) && next(flag.alternate);
  if (flag.type === "LogicalExpression") return next(flag.left) && next(flag.right);
  if (flag.type === "Identifier") {
    if (env.has(flag.name)) { const bound = env.get(flag.name); return next(bound.expression, bound.env); }
    if (ctx.constantFlag(flag.name) !== null) return READ_ONLY_CONSTANTS.has(ctx.constantFlag(flag.name));
    if (ctx.known.uniqueConsts.has(flag.name)) return next(ctx.known.uniqueConsts.get(flag.name), new Map());
    return false;
  }
  if (flag.type === "MemberExpression" && !flag.computed) {
    return READ_ONLY_CONSTANTS.has(flag.property.name) && ctx.isConstants(flag.object, env, depth + 1);
  }
  if (flag.type === "CallExpression" && flag.callee.type === "Identifier" && !env.has(flag.callee.name)
      && ctx.known.returns.has(flag.callee.name)) {
    const helper = ctx.known.returns.get(flag.callee.name);
    const scope = new Map();
    helper.params.forEach((param, index) => {
      if (param.type === "Identifier") scope.set(param.name, { expression: flag.arguments[index], env });
    });
    for (const [name, expression] of helper.locals) scope.set(name, { expression, env: scope });
    return next(helper.expression, scope);
  }
  return false;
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
      if (simple) returns.set(declaration.id.name, { expression: last.argument, locals, params: declaration.params });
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
    case "MethodDefinition": case "PropertyDefinition": return key === "value" || (parent.computed && key === "key");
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
  // Every identifier that declares a name, by name, so a name bound to
  // fs.constants is trusted only when no other declaration shares it.
  const declarations = new Map();
  walk(ast, (node, ancestors) => {
    if (node.type !== "Identifier") return;
    const { parent, key } = parents.get(node);
    const declares = (parent?.type === "VariableDeclarator" && key === "id")
      || (["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier"].includes(parent?.type) && key === "local")
      || (inPattern(ancestors, node) && !(parent?.type === "Property" && key === "key"));
    if (!declares) return;
    if (!declarations.has(node.name)) declarations.set(node.name, new Set());
    declarations.get(node.name).add(node);
  });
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
  const names = { fs: new Set(), module: new Set(), createRequire: new Set(), require: new Set(), constants: new Set() };
  const methods = new Map(); // local name -> fs method it is bound to
  const constantFlags = new Map(); // local name -> O_* name destructured from fs.constants
  const boundDeclarations = new Set(); // declaring identifiers bound from fs.constants
  const pending = [];
  const bind = (kind, name, method, declaration) => {
    if (kind === "constants" && declaration) boundDeclarations.add(declaration);
    if (kind === "method") {
      if (methods.get(name) === method) return;
      methods.set(name, method);
    } else {
      if (names[kind].has(name)) return;
      names[kind].add(name);
    }
    pending.push(name);
  };
  const trusted = name => [...(declarations.get(name) ?? [])].every(node => boundDeclarations.has(node));
  const flagContext = {
    known,
    constantFlag: name => (constantFlags.has(name) && trusted(name) ? constantFlags.get(name) : null),
    isConstants: (expression, env, depth) => {
      if (depth > 12 || !expression) return false;
      if (expression.type === "Identifier") {
        if (env.has(expression.name)) {
          const bound = env.get(expression.name);
          return flagContext.isConstants(bound.expression, bound.env, depth + 1);
        }
        return names.constants.has(expression.name) && trusted(expression.name);
      }
      if (expression.type === "MemberExpression" && !expression.computed && expression.property.name === "constants") {
        const object = expression.object;
        return (object.type === "Identifier" && names.fs.has(object.name))
          || (object.type === "MemberExpression" && !object.computed && object.property.name === "promises"
            && object.object.type === "Identifier" && names.fs.has(object.object.name));
      }
      return false;
    },
  };
  // Flags are judged once every name is bound.
  const flagChecks = [];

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
    if (pattern.type === "Identifier") return bind(kind, pattern.name, undefined, pattern);
    if (pattern.type === "AssignmentPattern") return bindPattern(pattern.left, kind, at);
    if (pattern.type !== "ObjectPattern") {
      if (kind === "constants") return;
      return escape(at, `${kind} destructured into an array pattern`);
    }
    for (const property of pattern.properties) {
      if (property.type === "RestElement") { if (kind !== "constants") escape(at, `rest of ${kind} kept as a value`); continue; }
      const keyName = property.computed ? staticSpecifier(property.key, known) : property.key.name ?? property.key.value;
      if (keyName === null || keyName === undefined) { if (kind !== "constants") escape(at, `${kind} destructured by a computed name`); continue; }
      const local = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
      if (kind === "fs") {
        if (keyName === "promises" || keyName === "default") bindPattern(property.value, "fs", at);
        else if (keyName === "constants") bindPattern(property.value, "constants", at);
        else if (TRACKED_METHODS.has(keyName)) {
          if (local.type === "Identifier") bind("method", local.name, keyName);
          else escape(at, `fs.${keyName} destructured into a pattern`);
        }
      } else if (kind === "constants") {
        if (local.type === "Identifier") { constantFlags.set(local.name, keyName); boundDeclarations.add(local); }
      } else if (kind === "module") {
        if (keyName === "createRequire") bindPattern(property.value, "createRequire", at);
        else if (!SAFE_MODULE_PROPERTIES.has(keyName)) escape(at, `node:module ${keyName}`);
      } else {
        escape(at, `${kind} destructured`);
      }
    }
  };

  // fs (or fs.constants) handed to a function call as argument `index`, or
  // as property `property` of an object literal argument: follow it into a
  // local function's parameter, or hand it to the imported function's module.
  const handTo = (call, index, property, kind, at) => {
    if (call.callee.type !== "Identifier") return false;
    const callee = call.callee.name;
    const local = functions.get(callee);
    if (local && local !== AMBIGUOUS) {
      let param = local[index];
      if (!param || param.type === "RestElement") return false;
      if (property === null) { bindPattern(param, kind, at); return true; }
      if (param.type === "AssignmentPattern") param = param.left;
      if (param.type !== "ObjectPattern") return false;
      const target = param.properties.find(entry => entry.type === "Property" && !entry.computed
        && (entry.key.name ?? entry.key.value) === property);
      if (!target) return kind === "constants";
      bindPattern(target.value, kind, at);
      return true;
    }
    if (imports.has(callee)) {
      if (kind === "fs") handoffs.push({ file, scope: scopeOf(at), from: imports.get(callee).from, name: imports.get(callee).name, index, property });
      return true;
    }
    return false;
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
      if (kind === "constants") return;
      return escape(node, `${kind === "method" ? `fs.${method}` : kind} stored in ${parent.left.type === "MemberExpression" ? "a property" : "a pattern"}`);
    }
    if (parent.type === "AssignmentPattern" && key === "right") {
      if (parent.left.type === "Identifier" && kind === "fs" && FS_PARAMETERS.has(parent.left.name)) return;
      return bindPattern(parent.left, kind, node);
    }
    if (parent.type === "CallExpression" && key === "arguments" && (kind === "fs" || kind === "constants")) {
      const index = parent.arguments.indexOf(node);
      if (handTo(parent, index, null, kind, node) || kind === "constants") return;
      return escape(node, `fs passed to ${parent.callee.type === "Identifier" ? parent.callee.name : "a function"}() argument ${index}`);
    }
    // { fsOps: fs } as an argument: followed like an argument of its own.
    if (parent.type === "Property" && (key === "value" || parent.shorthand) && !parent.computed && (kind === "fs" || kind === "constants")) {
      const object = parents.get(parent)?.parent;
      const holder = object?.type === "ObjectExpression" ? outerOf(object) : null;
      if (holder?.parent?.type === "CallExpression" && holder.key === "arguments") {
        const index = holder.parent.arguments.indexOf(holder.node);
        if (handTo(holder.parent, index, parent.key.name ?? parent.key.value, kind, node)) return;
      }
      if (kind === "constants") return;
      return escape(node, "fs stored in an object");
    }
    if (kind === "constants") return; // read, compared or passed around: only numbers

    if (kind === "method") {
      if (!call) return escape(node, `fs.${method} used as a value`);
      if (method === "open" || method === "openSync") return flagChecks.push({ at: parent, call: method, flag: parent.arguments[1] });
      if (FLAG_METHODS.has(method)) return flagChecks.push({ at: parent, call: method, options: parent.arguments[1] });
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
      if (property === "constants") return classify(parent, "constants");
      if (TRACKED_METHODS.has(property)) return classify(parent, "method", property);
      return;
    }
    return escape(node, `${kind} passed on as a value`);
  };

  // Seed: injected fs parameters, the CommonJS require, imports and re-exports.
  for (const name of FS_PARAMETERS) bind("fs", name);
  bind("require", "require");
  for (const statement of ast.body) {
    if ((statement.type === "ExportNamedDeclaration" || statement.type === "ExportAllDeclaration") && statement.source) {
      const from = statement.source.value;
      if (FS_MODULES.has(from) || MODULE_MODULES.has(from) || OTHER_FS_LIBRARIES.has(from)) escape(statement, `re-exports ${from}`);
    }
    if (statement.type !== "ImportDeclaration") continue;
    const from = statement.source.value;
    if (OTHER_FS_LIBRARIES.has(from)) escape(statement, `imports ${from}`);
    if (FS_MODULES.has(from)) {
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ImportSpecifier") { bind("fs", specifier.local.name); continue; }
        const imported = specifier.imported.name ?? specifier.imported.value;
        if (imported === "promises" || imported === "default") bind("fs", specifier.local.name);
        else if (imported === "constants") bind("constants", specifier.local.name, undefined, specifier.local);
        else if (TRACKED_METHODS.has(imported)) bind("method", specifier.local.name, imported);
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

  // Seed: dynamic imports, process members, eval and Function anywhere.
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
      if (property === "getBuiltinModule" || property === "eval") escape(node, property);
      const onProcess = rootName(node.object) === "process" || (node.object.type === "MemberExpression" && !node.object.computed && node.object.property.name === "process");
      if (["binding", "_linkedBinding"].includes(property) && onProcess) escape(node, `process.${property}`);
      const processItself = (node.object.type === "Identifier" && ["process", "globalThis"].includes(node.object.name))
        || (node.object.type === "MemberExpression" && !node.object.computed && node.object.property.name === "process");
      if (property === null && processItself) escape(node, `computed member on ${node.object.type === "Identifier" ? node.object.name : "process"}`);
    }
    if (node.type === "Identifier") {
      const { parent, key } = parents.get(node);
      // Destructured from process, or named any other way.
      if (node.name === "getBuiltinModule" && parent?.type !== "MemberExpression") escape(node, "getBuiltinModule");
      if (node.name === "eval" && isReference(node, parent, key)) escape(node, "eval");
      if (node.name === "Function" && (parent?.type === "CallExpression" || parent?.type === "NewExpression") && key === "callee") escape(node, "Function constructor");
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
      for (const kind of ["fs", "module", "createRequire", "require", "constants"]) {
        const tag = `${kind}:${reference.start}`;
        if (names[kind].has(name) && !classified.has(tag)) { classified.add(tag); classify(reference, kind); }
      }
      const tag = `method:${methods.get(name)}:${reference.start}`;
      if (methods.has(name) && !classified.has(tag)) { classified.add(tag); classify(reference, "method", methods.get(name)); }
    }
  }
  // open() and the flag-taking read methods, now that every name is bound.
  for (const check of flagChecks) {
    if (check.call === "open" || check.call === "openSync") {
      if (!isReadOnlyFlag(check.flag, flagContext)) site(check.at, check.call);
      continue;
    }
    const options = check.options;
    let writes = false;
    const absent = !options || (options.type === "Identifier" && options.name === "undefined")
      || (options.type === "UnaryExpression" && options.operator === "void");
    if (!absent && !(options.type === "Literal" && typeof options.value === "string")) {
      if (options.type !== "ObjectExpression") writes = true;
      else {
        for (const property of options.properties) {
          if (property.type !== "Property" || property.computed) { writes = true; continue; }
          const name = property.key.name ?? property.key.value;
          if ((name === "flag" || name === "flags") && !isReadOnlyFlag(property.value, flagContext)) writes = true;
        }
      }
    }
    if (writes) site(check.at, check.call);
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

// Whether the function this module exports as `name` takes parameter `index`
// (or, with `property`, that property of an object parameter) under a name
// the scanner tracks as fs (fsOps, fileSystem), so that what it does with it
// is scanned in this module. Only the exported binding counts: a nested or
// unexported function of the same name does not.
export function takesFsParameter(source, name, index, property = null) {
  const ast = parseAst(source);
  const topLevel = (local, depth = 0) => {
    if (depth > 4) return null;
    const found = [];
    for (const statement of ast.body) {
      const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === local) found.push(declaration.params);
      if (declaration?.type === "VariableDeclaration") {
        for (const declarator of declaration.declarations) {
          if (declarator.id.type === "Identifier" && declarator.id.name === local
              && (declarator.init?.type === "FunctionExpression" || declarator.init?.type === "ArrowFunctionExpression")) found.push(declarator.init.params);
          // export const writeOutputAtomic = writePdfOutputAtomic;
          if (declarator.id.type === "Identifier" && declarator.id.name === local && declaration.kind === "const"
              && declarator.init?.type === "Identifier") found.push(topLevel(declarator.init.name, depth + 1));
        }
      }
    }
    return found.length === 1 ? found[0] : null;
  };
  let local = null;
  for (const statement of ast.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === name) local = name;
    if (declaration?.type === "VariableDeclaration" && declaration.declarations.some(entry => entry.id.type === "Identifier" && entry.id.name === name)) local = name;
    if (!statement.source) {
      for (const specifier of statement.specifiers ?? []) {
        if ((specifier.exported.name ?? specifier.exported.value) === name) local = specifier.local.name ?? specifier.local.value;
      }
    }
  }
  const params = local === null ? null : topLevel(local);
  if (!params) return false;
  let param = params[index];
  if (param?.type === "AssignmentPattern") param = param.left;
  if (property !== null) {
    if (param?.type !== "ObjectPattern") return false;
    const entry = param.properties.find(candidate => candidate.type === "Property" && !candidate.computed
      && (candidate.key.name ?? candidate.key.value) === property);
    param = entry?.value?.type === "AssignmentPattern" ? entry.value.left : entry?.value;
  }
  return param?.type === "Identifier" && FS_PARAMETERS.has(param.name);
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
