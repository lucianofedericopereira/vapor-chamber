/**
 * The signature lines of a function, a variable or a class: read from TypeScript 7's declaration emit, then
 * printed as TypeScript 6's `signatureToString` / `typeToString` printed them for the reference.
 *
 * TypeScript prints a type node in one of three ways, and the reference shows all three:
 *
 * - REUSE: a type written in source, at a declaration (a parameter, a return type, a property, a type
 *   parameter's constraint), is printed as written. Only its names change: one not in scope where the
 *   documented declaration sits is written `import("./module").Name`, as the checker's symbol tracker does.
 * - TYPE: a type printed from the type the checker resolved (a variable's whole type, a type parameter's
 *   default). An alias survives only where the checker keeps the alias on the type (a union, an object
 *   literal, a function type, an alias of an alias); otherwise it is replaced by what it resolves to, a
 *   generic reference gets its default type arguments, and a union's members come in the checker's order.
 * - INFERRED: a type the declaration emit had to print because the source wrote none. TypeScript 7 printed
 *   it from the type already; two of its choices differ from TypeScript 6's and are undone here: it sorts a
 *   union's object members by name (TypeScript 6 by creation), and it writes `typeof f` for a function the
 *   declaration file can name (TypeScript 6's `typeToString` writes the function's signature).
 *
 * Every case not listed throws, naming the declaration: a guess here would print a signature nobody has
 * checked against TypeScript 6.
 */
import { readFileSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { parseAst } from 'rolldown/parseAst';
import { moduleOf, resolvePackage, resolveExport, resolveLocal, resolveModule, symbolOf } from './graph.mjs';
import { arrowSignature, printer } from './print.mjs';

const fail = (where, what) => {
  throw new Error(`[generate-api-docs] ${where}: ${what} is not printed; extend scripts/api-docs/types.mjs`);
};

let DTS = '';
const dtsOf = (file) => join(DTS, file.replace(/\.ts$/, '.d.ts'));
/** The source file a declaration file was emitted from, so a symbol has one identity in either world. */
const srcOf = (file) => (DTS && file.startsWith(DTS) ? relative(DTS, file).replace(/\.d\.ts$/, '.ts') : file);
const keyOf = (sym) => `${srcOf(sym.file)}#${sym.name}`;

/** TypeScript 6's creation order of its intrinsic types (checker.ts), which is the order a union prints them in. */
const INTRINSIC_RANK = {
  TSAnyKeyword: 1, TSUnknownKeyword: 2, TSUndefinedKeyword: 3, TSNullKeyword: 4, TSStringKeyword: 5, TSNumberKeyword: 6,
  TSBigIntKeyword: 7, TSBooleanKeyword: 8, TSSymbolKeyword: 10, TSVoidKeyword: 11, TSNeverKeyword: 12, TSObjectKeyword: 13,
};
const rankOf = (n) => INTRINSIC_RANK[n.type] ?? (n.type === 'TSLiteralType' && typeof n.literal.value === 'boolean' ? (n.literal.value ? 9 : 8) : undefined);

const ident = (name) => ({ type: 'Identifier', name });
const ref = (name, args) => ({ type: 'TSTypeReference', typeName: ident(name), typeArguments: args?.length ? { type: 'TSTypeParameterInstantiation', params: args } : null });

/** What `name` means in `file`'s scope: a symbol (with the package it came through, if any), a namespace, or null. */
function lookup(file, name, ns) {
  if (ns?.decls.has(name)) return { nsMember: true, qualified: `${ns.name}.${name}`, ...nsSymbol(ns, name) };
  const m = moduleOf(file);
  const imported = m.imports.get(name);
  if (imported) {
    if (imported.namespace) return { namespaceImport: imported.from };
    const r = resolveLocal(file, name, new Set(), true);
    if (!r) fail(file, `the imported name ${name} (it resolves to nothing)`);
    return { ...r, via: imported.from.startsWith('.') ? undefined : imported.from, imported: imported.imported };
  }
  if (m.decls.has(name)) return symbolOf(file, name);
  if (m.namespaces.has(name)) return { namespace: m.namespaces.get(name), file, name };
  return null;
}

/** The name `sym` prints under in `enclosing` (a source file): its local name there, or an import type. */
function nameIn(sym, enclosing, via, importedName) {
  const m = moduleOf(enclosing);
  const key = keyOf(sym);
  if (m.decls.has(sym.name) && keyOf(symbolOf(enclosing, sym.name)) === key) return sym.name;
  for (const [local, imp] of m.imports) {
    if (imp.namespace) continue;
    const r = resolveLocal(enclosing, local, new Set(), true);
    if (r && !r.external && !r.namespace && keyOf(r) === key) return local;
  }
  const file = srcOf(sym.file);
  const pkg = packageOf(file);
  if (pkg) {
    // Inside its own package a name prints bare: what TypeScript 6 printed for the one package export
    // this repository re-exports (Vitest's `expect`, whose signature names Vitest's `Assertion`).
    if (packageOf(enclosing) === pkg) return sym.name;
    if (via) return `import("${via}").${importedName ?? sym.name}`;
    const exported = packageExports(pkg).get(key);
    // A name the package does not export cannot be written at all: the caller prints what it stands for.
    return exported ? `import("${pkg}").${exported}` : null;
  }
  if (via) return `import("${via}").${importedName ?? sym.name}`;
  const target = moduleOf(file);
  let exported = target.exported.has(sym.name) ? sym.name : undefined;
  for (const [name, t] of target.named) if (!exported && 'local' in t && t.local === sym.name) exported = name;
  if (!exported) fail(enclosing, `naming ${sym.name}, which ${file} does not export`);
  let spec = relative(dirname(enclosing), file).replace(/\.ts$/, '');
  if (!spec.startsWith('.')) spec = `./${spec}`;
  return `import("${spec}").${exported}`;
}

/** The lib.d.ts names that are type aliases (the rest of the globals a type names here are interfaces). */
const LIB_ALIASES = new Set(['Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'ConstructorParameters', 'InstanceType', 'Awaited', 'Uppercase', 'Lowercase', 'Capitalize', 'Uncapitalize', 'NoInfer']);

/** The package a node_modules path belongs to (`vitest`, `@vue/runtime-vapor`), or null for a project file. */
function packageOf(file) {
  const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file);
  return m ? m[1] : null;
}

const packageExportCache = new Map();
/** Symbol key -> the name a package's main entry exports it under. */
function packageExports(pkg) {
  if (packageExportCache.has(pkg)) return packageExportCache.get(pkg);
  const entry = resolvePackage(join(process.cwd(), 'package.json'), pkg);
  const out = new Map();
  const names = new Set();
  const collect = (file, seen = new Set()) => {
    if (seen.has(file)) return;
    seen.add(file);
    const m = moduleOf(file);
    for (const n of [...m.named.keys(), ...m.exported]) names.add(n);
    for (const star of m.stars) {
      const t = resolveModule(file, star);
      if (t) collect(t, seen);
    }
  };
  collect(entry);
  for (const n of names) {
    const r = resolveExport(entry, n, new Set(), true);
    if (r && !r.external && !r.namespace && !r.namespaceImport && !out.has(keyOf(r))) out.set(keyOf(r), n);
  }
  packageExportCache.set(pkg, out);
  return out;
}

/** A global namespace (`Chai`) from the types a file references (`/// <reference types="chai" />`). */
const namespaceCache = new Map();
function globalNamespace(file, name) {
  const text = moduleOf(file).text;
  for (const [, types] of text.matchAll(/\/\/\/\s*<reference\s+types="([^"]+)"\s*\/>/g)) {
    let target;
    try { target = resolvePackage(file, `@types/${types}`); } catch { target = resolvePackage(file, types); }
    const key = `${target}#${name}`;
    if (!namespaceCache.has(key)) {
      const ast = parseAst(readFileSync(target, 'utf8'), { lang: 'dts' }, target);
      let found = null;
      const scan = (body) => {
        for (const st of body) {
          const n = st.type === 'ExportNamedDeclaration' ? st.declaration : st;
          if (n?.type !== 'TSModuleDeclaration') continue;
          if (n.global || n.kind === 'global') scan(n.body?.body ?? []);
          else if (n.id?.type === 'Identifier' && n.id.name === name) found = n;
        }
      };
      scan(ast.body);
      let ns = null;
      if (found) {
        ns = { name, file: target, decls: new Map() };
        for (const st of found.body.body) {
          const n = st.type === 'ExportNamedDeclaration' ? st.declaration : st;
          const meaning = { TSInterfaceDeclaration: 'Interface', TSTypeAliasDeclaration: 'TypeAlias' }[n?.type];
          if (!meaning) continue;
          if (!ns.decls.has(n.id.name)) ns.decls.set(n.id.name, []);
          ns.decls.get(n.id.name).push({ file: target, meaning, node: n, statement: st, list: n });
        }
      }
      namespaceCache.set(key, ns);
    }
    if (namespaceCache.get(key)) return namespaceCache.get(key);
  }
  return null;
}
const nsSymbol = (ns, name) => ({ key: `${ns.file}#${ns.name}.${name}`, file: ns.file, name, declarations: ns.decls.get(name), ns });

const declOf = (sym, meaning) => sym.declarations.find((d) => d.meaning === meaning);
const aliasBody = (decl) => decl.node.typeAnnotation;

/**
 * Rewrites a type node into one the printer prints as TypeScript 6 would, in `ctx.mode` (reuse, type or
 * inferred). `ctx.file` is the file whose scope the node's names are in, `ctx.enclosing` the source file of
 * the documented declaration, `ctx.params` the type parameters in scope and `ctx.subst` their arguments.
 */
function rewrite(node, ctx) {
  const go = (n, over = {}) => rewrite(n, { ...ctx, ...over });
  const where = `${ctx.enclosing} (${ctx.what})`;
  switch (node.type) {
    case 'TSTypeReference': {
      if (node.typeName.type !== 'Identifier') return rewriteQualified(node, ctx);
      const name = node.typeName.name;
      const args = node.typeArguments?.params.map((a) => go(a)) ?? [];
      if (ctx.params?.has(name)) return ref(name, args);
      if (ctx.subst?.has(name)) {
        if (args.length) fail(where, `type arguments on the type parameter ${name}`);
        const sub = ctx.subst.get(name);
        return sub.done ? sub.node : rewrite(sub.node, { ...sub.ctx, mode: ctx.mode, enclosing: ctx.enclosing, what: ctx.what });
      }
      const found = lookup(ctx.file, name, ctx.ns);
      if (!found) {
        // A global (lib.d.ts, @types/node): its name is in scope everywhere.
        if (ctx.mode === 'type' && name === 'Array' && args.length === 1) return { type: 'TSArrayType', elementType: args[0] };
        if (ctx.mode === 'type' && name === 'ReadonlyArray' && args.length === 1) return { type: 'TSTypeOperator', operator: 'readonly', typeAnnotation: { type: 'TSArrayType', elementType: args[0] } };
        return ref(name, args);
      }
      if (found.nsMember) return ref(found.qualified, args);
      if (found.namespace || found.namespaceImport || found.external) fail(where, `the reference ${name}`);
      if (ctx.mode === 'type') return fromType(found, args, ctx);
      const printed = nameIn(found, ctx.enclosing, found.via, found.imported);
      return printed === null ? unnameable(found, node.typeArguments?.params ?? [], ctx) : ref(printed, args);
    }
    case 'TSUnionType': {
      const members = [];
      for (const t of node.types) {
        const r = go(t);
        if (r.type === 'TSUnionType' && ctx.mode !== 'reuse' && !r.origin) members.push(...r.types);
        else members.push(r);
      }
      return { type: 'TSUnionType', types: ctx.mode === 'reuse' ? members : unionOrder(members, ctx) };
    }
    case 'TSTypeLiteral':
      // An object type's members are declarations: TypeScript 6 reuses their written types, unless the
      // whole object was inferred (then the members were printed from the type too).
      return { ...node, members: node.members.map((m) => rewriteMember(m, { ...ctx, mode: ctx.mode === 'type' ? 'reuse' : ctx.mode })) };
    case 'TSFunctionType':
    case 'TSConstructorType':
      return rewriteSignature(node, { ...ctx, mode: ctx.mode === 'type' ? 'reuse' : ctx.mode });
    case 'TSTypeQuery': {
      if (node.exprName.type === 'TSImportType' || node.exprName.type !== 'Identifier') {
        if (ctx.mode === 'reuse') return node;
        fail(where, 'a typeof of a qualified name');
      }
      const found = lookup(ctx.file, node.exprName.name);
      if (!found || found.external || found.namespace) fail(where, `typeof ${node.exprName.name}`);
      if (ctx.mode === 'reuse') return { ...node, exprName: ident(nameIn(found, ctx.enclosing, found.via, found.imported)) };
      return typeOfValue(found, ctx);
    }
    case 'TSImportType':
      return { ...node, typeArguments: node.typeArguments && { ...node.typeArguments, params: node.typeArguments.params.map((a) => go(a)) } };
    case 'TSArrayType':
      return { ...node, elementType: go(node.elementType) };
    case 'TSIntersectionType':
      return { ...node, types: node.types.map((t) => go(t)) };
    case 'TSTupleType':
      return { ...node, elementTypes: node.elementTypes.map((t) => go(t)) };
    case 'TSNamedTupleMember':
      return { ...node, elementType: go(node.elementType) };
    case 'TSOptionalType':
    case 'TSRestType':
      return { ...node, typeAnnotation: go(node.typeAnnotation) };
    case 'TSIndexedAccessType':
      return { ...node, objectType: go(node.objectType), indexType: go(node.indexType) };
    case 'TSTypeOperator':
      return { ...node, typeAnnotation: go(node.typeAnnotation) };
    case 'TSConditionalType': {
      const params = new Set(ctx.params);
      collectInfers(node.extendsType, params);
      return { ...node, checkType: go(node.checkType), extendsType: go(node.extendsType, { params }), trueType: go(node.trueType, { params }), falseType: go(node.falseType) };
    }
    case 'TSInferType':
      return { ...node, typeParameter: { ...node.typeParameter, constraint: node.typeParameter.constraint && go(node.typeParameter.constraint) } };
    case 'TSMappedType': {
      const params = new Set(ctx.params).add(node.key.name);
      return { ...node, constraint: go(node.constraint), nameType: node.nameType && go(node.nameType, { params }), typeAnnotation: node.typeAnnotation && go(node.typeAnnotation, { params }) };
    }
    case 'TSTemplateLiteralType':
      if (ctx.mode === 'type') return templateFromType(node, ctx);
      return { ...node, types: node.types.map((t) => go(t)) };
    case 'TSTypePredicate':
      return { ...node, typeAnnotation: node.typeAnnotation && { ...node.typeAnnotation, typeAnnotation: go(node.typeAnnotation.typeAnnotation) } };
    case 'TSLiteralType':
      return node;
    default:
      if (rankOf(node) !== undefined || node.type === 'TSThisType' || node.type === 'TSIntrinsicKeyword') return node;
      fail(where, `the type node ${node.type}`);
  }
}

function rewriteQualified(node, ctx) {
  // `NS.Name`: the leftmost name decides where it lives; a namespace keeps its path.
  let left = node.typeName;
  while (left.type === 'TSQualifiedName') left = left.left;
  const found = lookup(ctx.file, left.name);
  if (found && !found.namespace && !found.namespaceImport) fail(`${ctx.enclosing} (${ctx.what})`, `the qualified reference through ${left.name}`);
  const args = node.typeArguments?.params.map((a) => rewrite(a, ctx)) ?? [];
  return { ...node, typeArguments: args.length ? { type: 'TSTypeParameterInstantiation', params: args } : null };
}

function collectInfers(n, into) {
  if (!n || typeof n !== 'object') return;
  if (n.type === 'TSInferType') into.add(n.typeParameter.name.name);
  for (const v of Object.values(n)) {
    if (Array.isArray(v)) for (const x of v) collectInfers(x, into);
    else if (v && typeof v === 'object' && typeof v.type === 'string') collectInfers(v, into);
  }
}

function rewriteMember(m, ctx) {
  const t = (a) => a && { ...a, typeAnnotation: rewrite(a.typeAnnotation, ctx) };
  switch (m.type) {
    case 'TSPropertySignature':
      return { ...m, typeAnnotation: t(m.typeAnnotation) };
    case 'TSIndexSignature':
      return { ...m, parameters: m.parameters.map((p) => ({ ...p, typeAnnotation: t(p.typeAnnotation) })), typeAnnotation: t(m.typeAnnotation) };
    case 'TSMethodSignature':
    case 'TSCallSignatureDeclaration':
    case 'TSConstructSignatureDeclaration':
      return rewriteSignature(m, ctx);
  }
  fail(`${ctx.enclosing} (${ctx.what})`, `the member ${m.type}`);
}

/** A signature's type parameters (constraints as written, defaults from the type), parameters and return type. */
function rewriteSignature(sig, ctx) {
  const params = new Set(ctx.params);
  for (const tp of sig.typeParameters?.params ?? []) params.add(tp.name.name);
  const inner = { ...ctx, params, returnMode: undefined };
  const typeParameters = sig.typeParameters && {
    ...sig.typeParameters,
    params: sig.typeParameters.params.map((tp) => ({
      ...tp,
      constraint: tp.constraint && rewrite(tp.constraint, inner),
      // A type parameter's default is printed from its type, whatever mode the signature is in.
      default: tp.default && rewrite(tp.default, { ...inner, mode: 'type' }),
    })),
  };
  const ann = (a, mode = inner.mode) => a && { ...a, typeAnnotation: rewrite(a.typeAnnotation, { ...inner, mode }) };
  return {
    ...sig,
    typeParameters,
    params: sig.params.map((p) => (p.type === 'RestElement' ? { ...p, typeAnnotation: ann(p.typeAnnotation) } : { ...p, typeAnnotation: ann(p.typeAnnotation) })),
    returnType: ann(sig.returnType, ctx.returnMode ?? inner.mode),
  };
}

/**
 * A named type printed from its type: an interface or class keeps its name, with default type arguments
 * filled in; an alias keeps its name where the checker attaches the alias to the type, and is replaced by
 * its body where it does not.
 */
function fromType(sym, args, ctx) {
  const where = `${ctx.enclosing} (${ctx.what})`;
  const iface = declOf(sym, 'Interface') ?? declOf(sym, 'Class');
  const alias = declOf(sym, 'TypeAlias');
  const name = () => nameIn(sym, ctx.enclosing, sym.via, sym.imported);
  const declFile = (d) => d.file;
  const filled = (d) => {
    const tps = d.node.typeParameters?.params ?? [];
    if (args.length > tps.length) fail(where, `too many type arguments for ${sym.name}`);
    const out = [...args];
    const subst = new Map();
    tps.forEach((tp, i) => {
      if (i < out.length) subst.set(tp.name.name, { done: true, node: out[i] });
      else {
        if (!tp.default) fail(where, `${sym.name} without its type arguments`);
        const r = rewrite(tp.default, { ...ctx, file: declFile(d), subst, params: new Set(), mode: 'type' });
        out.push(r);
        subst.set(tp.name.name, { done: true, node: r });
      }
    });
    return { out, subst };
  };
  if (iface) {
    const printed = name();
    if (printed === null) fail(where, `the interface ${sym.name}, which its package does not export`);
    return ref(printed, filled(iface).out);
  }
  if (!alias) fail(where, `the reference ${sym.name} (${sym.declarations.map((d) => d.meaning).join(', ')})`);
  const body = aliasBody(alias);
  const { out, subst } = filled(alias);
  const keep = () => {
    const printed = name();
    return printed === null ? unnameable(sym, out, ctx) : ref(printed, out);
  };
  const inBody = { ...ctx, file: declFile(alias), subst, params: new Set(), mode: 'type' };
  switch (body.type) {
    // The checker attaches the alias to these: the name prints.
    case 'TSTypeLiteral':
    case 'TSUnionType':
    case 'TSIntersectionType':
    case 'TSFunctionType':
    case 'TSConstructorType':
    case 'TSMappedType':
    case 'TSIndexedAccessType':
      return keep();
    case 'TSTypeReference': {
      // An alias of a generic alias instantiation becomes that instantiation's alias; of anything else, it
      // is the thing it names.
      const target = body.typeName.type === 'Identifier' ? lookup(alias.file, body.typeName.name) : undefined;
      const targetIsAlias = target === null ? LIB_ALIASES.has(body.typeName.name) : target && !target.namespace && declOf(target, 'TypeAlias');
      if (targetIsAlias && body.typeArguments?.params.length) return keep();
      return rewrite(body, inBody);
    }
    case 'TSConditionalType':
      if (alias.node.typeParameters?.params.length) return keep();
      return rewrite(evaluateConditional(body, inBody, where), inBody);
    case 'TSTemplateLiteralType':
    case 'TSArrayType':
    case 'TSTupleType':
    case 'TSLiteralType':
    case 'TSTypeOperator':
      return rewrite(body, inBody);
    default:
      if (rankOf(body) !== undefined) return body;
      fail(where, `the alias ${sym.name} of a ${body.type}`);
  }
}

/**
 * A conditional type the checker resolves where it is written. Only the shape this repository writes is
 * evaluated: `[keyof I] extends [never] ? A : B`, true when the interface I has no members anywhere in the
 * program (an augmentation adds them in a consumer's program, never in this one).
 */
function evaluateConditional(body, ctx, where) {
  const c = body.checkType;
  const e = body.extendsType;
  const single = (t) => t.type === 'TSTupleType' && t.elementTypes.length === 1 ? t.elementTypes[0] : undefined;
  const inner = single(c);
  if (inner?.type === 'TSTypeOperator' && inner.operator === 'keyof' && inner.typeAnnotation.type === 'TSTypeReference' && single(e)?.type === 'TSNeverKeyword') {
    const sym = lookup(ctx.file, inner.typeAnnotation.typeName.name);
    const decls = sym?.declarations?.filter((d) => d.meaning === 'Interface') ?? [];
    if (!decls.length || decls.length !== sym.declarations.length) fail(where, 'keyof of something other than an interface');
    const empty = decls.every((d) => d.node.body.body.length === 0 && !d.node.extends?.length);
    return empty ? body.trueType : body.falseType;
  }
  fail(where, 'evaluating this conditional type');
}

/** `\`p${U}\`` with U a union of string literals is the union of each spelled out, in U's order. */
function templateFromType(node, ctx) {
  let strings = [''];
  node.quasis.forEach((q, i) => {
    strings = strings.map((s) => s + q.value.cooked);
    if (i < node.types.length) {
      const values = literalsOf(node.types[i], ctx);
      strings = strings.flatMap((s) => values.map((v) => s + v));
    }
  });
  const lits = strings.map((s) => ({ type: 'TSLiteralType', literal: { type: 'Literal', value: s } }));
  return lits.length === 1 ? lits[0] : { type: 'TSUnionType', types: lits };
}

/** The string literals a type resolves to, in its union's order: what a template literal type spells out. */
function literalsOf(node, ctx) {
  if (node.type === 'TSLiteralType' && typeof node.literal.value === 'string') return [node.literal.value];
  if (node.type === 'TSUnionType') return node.types.flatMap((t) => literalsOf(t, ctx));
  if (node.type === 'TSTypeReference' && node.typeName.type === 'Identifier' && !node.typeArguments) {
    const sym = lookup(ctx.file, node.typeName.name);
    const alias = sym && !sym.namespace && declOf(sym, 'TypeAlias');
    if (alias && !alias.node.typeParameters) return literalsOf(aliasBody(alias), { ...ctx, file: alias.file });
  }
  fail(`${ctx.enclosing} (${ctx.what})`, `a template literal type over ${node.type}`);
}

/** `typeof f` printed from its type: the function's signature as a function type (several: a type literal). */
function typeOfValue(sym, ctx) {
  const where = `${ctx.enclosing} (${ctx.what})`;
  const fns = sym.declarations.filter((d) => d.meaning === 'Function');
  if (!fns.length || fns.length !== sym.declarations.length) fail(where, `typeof ${sym.name}, which is not a function`);
  const src = srcOf(sym.file);
  const written = symbolOf(src, sym.name).declarations.filter((d) => d.meaning === 'Function');
  const sources = written.length > 1 ? written.filter((d) => d.node.body == null) : written;
  const dts = moduleOf(dtsOf(src)).decls.get(sym.name)?.filter((d) => d.meaning === 'Function');
  if (!dts?.length) fail(where, `typeof ${sym.name} (missing from the emitted declarations)`);
  const sigs = dts.map((d, i) => rewriteSignature(
    { type: 'TSFunctionType', typeParameters: d.node.typeParameters, params: d.node.params, returnType: d.node.returnType },
    { ...ctx, file: d.file, params: new Set(), subst: undefined, mode: 'reuse', returnMode: sources[i]?.node.returnType ? 'reuse' : 'inferred' },
  ));
  if (sigs.length === 1) return sigs[0];
  return { type: 'TSTypeLiteral', members: sigs.map((s) => ({ ...s, type: 'TSCallSignatureDeclaration' })) };
}

/**
 * A union's members in TypeScript 6's order: by type creation, which puts the intrinsics first (in the order
 * the checker creates them), keeps an element before its array (an array type is made from its element),
 * prints `null` and then `undefined` last (`formatUnionTypes`), and merges `false | true` into `boolean`.
 * The order of other object members is the creation order where a rule shows it (creationOrder).
 */
function unionOrder(members, ctx) {
  const p = printer();
  let list = [...members];
  // false | true -> boolean, where the first of them stood.
  const bools = list.filter((m) => m.type === 'TSLiteralType' && typeof m.literal.value === 'boolean');
  if (bools.length === 2) {
    const at = list.indexOf(bools[0]);
    list = list.filter((m) => !bools.includes(m));
    list.splice(at, 0, { type: 'TSBooleanKeyword' });
  }
  const nullish = (m) => m.type === 'TSNullKeyword' || m.type === 'TSUndefinedKeyword';
  const intrinsics = list.filter((m) => !nullish(m) && rankOf(m) !== undefined).sort((a, b) => rankOf(a) - rankOf(b));
  let rest = list.filter((m) => !nullish(m) && rankOf(m) === undefined);
  if (ctx.mode === 'inferred') rest = creationOrder(rest, ctx, p);
  const tail = [list.find((m) => m.type === 'TSNullKeyword'), list.find((m) => m.type === 'TSUndefinedKeyword')].filter(Boolean);
  return [...intrinsics, ...rest, ...tail];
}

function creationOrder(rest, ctx, p) {
  let out = [...rest];
  // Object types the declaring package lists in one union alias were created resolving that alias, in its order.
  const named = out.filter((m) => m.type === 'TSImportType' || m.type === 'TSTypeReference');
  const order = named.length >= 2 ? aliasOrder(named, ctx) : undefined;
  if (order) {
    let k = 0;
    out = out.map((m) => (named.includes(m) ? order[k++] : m));
  }
  // An array type is created from its element, so the element comes first.
  for (const array of out.filter((m) => m.type === 'TSArrayType')) {
    const element = out.find((m) => m !== array && p(m) === p(array.elementType));
    if (element && out.indexOf(element) > out.indexOf(array)) {
      out.splice(out.indexOf(element), 1);
      out.splice(out.indexOf(array), 0, element);
    }
  }
  // Past these facts the creation order is the order TypeScript 6 first met each type, which the old
  // generator's alphabetical walk made alphabetical in practice: TypeScript 7's name order is kept.
  return out;
}

function aliasOrder(objects, ctx) {
  const base = (m) => (m.type === 'TSImportType' ? { from: m.source.value, name: m.qualifier?.name } : m.type === 'TSTypeReference' && m.typeName.type === 'Identifier' ? { name: m.typeName.name } : undefined);
  const bases = objects.map(base);
  if (bases.some((b) => !b?.name)) return undefined;
  const pkg = bases.find((b) => b.from)?.from;
  if (!pkg || bases.some((b) => b.from && b.from !== pkg)) return undefined;
  // Every union alias the package exports, searched in its declaration files.
  const anyName = bases.find((b) => b.from).name;
  const sym = resolveExport(resolveModule(join(process.cwd(), 'package.json'), pkg), anyName, new Set(), true);
  if (!sym || sym.external) return undefined;
  const m = moduleOf(sym.file);
  for (const [, decls] of m.decls) {
    const a = decls.find((d) => d.meaning === 'TypeAlias' && d.node.typeAnnotation.type === 'TSUnionType');
    if (!a) continue;
    const names = a.node.typeAnnotation.types.map((t) => (t.type === 'TSTypeReference' && t.typeName.type === 'Identifier' ? t.typeName.name : null));
    if (bases.every((b) => names.includes(b.name))) {
      return [...objects].sort((x, y) => names.indexOf(base(x).name) - names.indexOf(base(y).name));
    }
  }
  return undefined;
}

/**
 * An alias the documented declaration's file cannot name (its package does not export it) prints as what it
 * stands for, as the checker does when no symbol chain reaches it: a union keeps its own parentheses
 * (TypeScript's union origin), and an alias of `Omit` / `Pick` prints the object those produce.
 */
function unnameable(sym, args, ctx) {
  const where = `${ctx.enclosing} (${ctx.what})`;
  const alias = declOf(sym, 'TypeAlias');
  if (!alias) fail(where, `${sym.name}, which its package does not export`);
  const tps = alias.node.typeParameters?.params ?? [];
  const subst = new Map();
  tps.forEach((tp, i) => {
    const node = i < args.length ? args[i] : tp.default ? rewrite(tp.default, { ...ctx, file: alias.file, subst, params: new Set(), mode: 'type' }) : fail(where, `${sym.name} without its type arguments`);
    subst.set(tp.name.name, { done: true, node });
  });
  const body = aliasBody(alias);
  const inBody = { ...ctx, file: alias.file, subst, params: new Set(), mode: 'type' };
  if (body.type === 'TSTypeReference' && body.typeName.type === 'Identifier' && ['Omit', 'Pick'].includes(body.typeName.name) && lookup(alias.file, body.typeName.name, ctx.ns) === null) {
    return mappedPick(body, inBody);
  }
  const r = rewrite(body, inBody);
  return r.type === 'TSUnionType' ? { ...r, origin: true } : r;
}

/** `T | undefined` for an optional member printed from its type (TypeScript's addUndefined: a nested union keeps its parentheses). */
function addUndefined(node, optional) {
  if (!optional) return node;
  if (node.type === 'TSUnionType' && node.types.some((t) => t.type === 'TSUndefinedKeyword')) return node;
  return { type: 'TSUnionType', types: [node, { type: 'TSUndefinedKeyword' }], origin: true };
}

/**
 * `Omit<I, K>` / `Pick<I, K>` over an interface, as the object the mapped type resolves to: each kept
 * property with its modifiers, its written type and, when optional, `| undefined`. Properties come in the
 * interface's declaration order (Omit) or K's order (Pick): TypeScript 6 orders them by the creation of
 * their string literal types, which follows what its checker happened to resolve first (log 36.F60.9).
 */
function mappedPick(body, ctx) {
  const where = `${ctx.enclosing} (${ctx.what})`;
  const [t, k] = body.typeArguments.params;
  if (t.type !== 'TSTypeReference' || t.typeName.type !== 'Identifier' || t.typeArguments) fail(where, `${body.typeName.name} over something other than a plain interface`);
  const sym = lookup(ctx.file, t.typeName.name, ctx.ns);
  const decls = sym?.declarations?.filter((d) => d.meaning === 'Interface') ?? [];
  if (!decls.length || decls.length !== sym.declarations.length) fail(where, `${body.typeName.name} over ${t.typeName.name}`);
  const keys = literalsOf(k, ctx);
  const props = [];
  for (const d of decls) {
    if (d.node.extends?.length) fail(where, `${body.typeName.name} over the extending interface ${t.typeName.name}`);
    for (const m of d.node.body.body) {
      if (m.type !== 'TSPropertySignature' || m.computed || m.key.type !== 'Identifier') fail(where, `${body.typeName.name} over a ${m.type}`);
      if (!props.some((p) => p.m.key.name === m.key.name)) props.push({ m, file: d.file });
    }
  }
  const kept = body.typeName.name === 'Omit'
    ? props.filter((p) => !keys.includes(p.m.key.name))
    : keys.map((key) => props.find((p) => p.m.key.name === key) ?? fail(where, `Pick of the missing key ${key}`));
  return {
    type: 'TSTypeLiteral',
    members: kept.map(({ m, file }) => ({
      ...m,
      typeAnnotation: { type: 'TSTypeAnnotation', typeAnnotation: addUndefined(rewrite(m.typeAnnotation.typeAnnotation, { ...ctx, file, subst: undefined, params: new Set(), mode: 'reuse' }), m.optional) },
    })),
  };
}

/**
 * The call signatures of a type, in the checker's order: an interface's own (across its merged
 * declarations), then each base's; an intersection's, member by member; an alias's body's. Each comes with
 * the context its nodes are read in and the type arguments in force (`subst`). A package's module
 * augmentations of an interface are not merged: they declare members, never call signatures, in the
 * packages this repository documents through.
 */
function callSignaturesOf(node, ctx) {
  const where = `${ctx.enclosing} (${ctx.what})`;
  switch (node.type) {
    case 'TSFunctionType':
      return [{ sig: node, ctx }];
    case 'TSTypeLiteral':
      return node.members.filter((m) => m.type === 'TSCallSignatureDeclaration').map((sig) => ({ sig, ctx }));
    case 'TSIntersectionType':
      return node.types.flatMap((t) => callSignaturesOf(t, ctx));
    case 'TSMappedType':
      return [];
    case 'TSTypeReference':
      break;
    default:
      return [];
  }
  const name = node.typeName;
  let found;
  if (name.type === 'TSQualifiedName') {
    if (name.left.type !== 'Identifier' || lookup(ctx.file, name.left.name, ctx.ns)) fail(where, 'a qualified base type');
    const ns = globalNamespace(ctx.file, name.left.name) ?? fail(where, `the namespace ${name.left.name}`);
    found = ns.decls.has(name.right.name) ? nsSymbol(ns, name.right.name) : fail(where, `${name.left.name}.${name.right.name}`);
  } else {
    if (ctx.params?.has(name.name)) return [];
    if (ctx.subst?.has(name.name)) {
      const sub = ctx.subst.get(name.name);
      if (sub.done) fail(where, `call signatures of the type argument ${name.name}`);
      return callSignaturesOf(sub.node, sub.ctx);
    }
    found = lookup(ctx.file, name.name, ctx.ns);
    if (found === null) return [];
  }
  if (found.namespace || found.namespaceImport || found.external) fail(where, `call signatures of ${node.typeName.name ?? 'a qualified name'}`);
  const args = node.typeArguments?.params ?? [];
  const bind = (decl) => {
    const subst = new Map();
    const tps = decl.node.typeParameters?.params ?? [];
    tps.forEach((tp, i) => {
      if (i < args.length) subst.set(tp.name.name, { node: args[i], ctx });
      else if (tp.default) subst.set(tp.name.name, { node: tp.default, ctx: { ...ctx, file: decl.file, ns: found.ns, subst } });
      else fail(where, `${found.name} without its type arguments`);
    });
    return { ...ctx, file: decl.file, ns: found.ns, subst, params: new Set() };
  };
  const ifaces = found.declarations.filter((d) => d.meaning === 'Interface');
  if (ifaces.length) {
    const own = ifaces.flatMap((d) => d.node.body.body.filter((m) => m.type === 'TSCallSignatureDeclaration').map((sig) => ({ sig, ctx: bind(d) })));
    const bases = ifaces.flatMap((d) => (d.node.extends ?? []).flatMap((h) => {
      const typeName = h.expression.type === 'MemberExpression'
        ? { type: 'TSQualifiedName', left: h.expression.object, right: h.expression.property }
        : h.expression;
      return callSignaturesOf({ type: 'TSTypeReference', typeName, typeArguments: h.typeArguments }, bind(d));
    }));
    return [...own, ...bases];
  }
  const alias = declOf(found, 'TypeAlias');
  if (alias) return callSignaturesOf(aliasBody(alias), bind(alias));
  return [];
}

/** Whether a node names any of `names` (a type parameter an instantiation replaced). */
function mentions(node, names) {
  if (!names.size || !node || typeof node !== 'object') return false;
  if (node.type === 'TSTypeReference' && node.typeName.type === 'Identifier' && names.has(node.typeName.name)) return true;
  for (const v of Object.values(node)) {
    if (Array.isArray(v) ? v.some((x) => mentions(x, names)) : v && typeof v === 'object' && typeof v.type === 'string' && mentions(v, names)) return true;
  }
  return false;
}

/**
 * One collected call signature, printed. A signature of an instantiated generic is a new signature: its
 * type parameters are fresh, so a written type that names one of them, or a replaced outer parameter, no
 * longer describes it and is printed from the type (an optional parameter's with `| undefined`); every
 * other written type is reused.
 */
function printCallSignature({ sig, ctx }, base, p) {
  const replaced = new Set(ctx.subst ? [...ctx.subst.keys()] : []);
  if (!replaced.size) return arrowSignature(rewriteSignature(sig, { ...base, ...ctx, mode: 'reuse' }), p);
  const affected = new Set([...replaced, ...(sig.typeParameters?.params.map((tp) => tp.name.name) ?? [])]);
  const params = new Set((sig.typeParameters?.params ?? []).map((tp) => tp.name.name));
  const inner = { ...base, ...ctx, params };
  const pick = (n) => (mentions(n, affected) ? 'type' : 'reuse');
  const typeParameters = sig.typeParameters && {
    ...sig.typeParameters,
    params: sig.typeParameters.params.map((tp) => ({
      ...tp,
      constraint: tp.constraint && rewrite(tp.constraint, { ...inner, mode: pick(tp.constraint) }),
      default: tp.default && rewrite(tp.default, { ...inner, mode: 'type' }),
    })),
  };
  const param = (x) => {
    const ann = x.typeAnnotation?.typeAnnotation;
    if (!ann) return x;
    const mode = pick(ann);
    let t = rewrite(ann, { ...inner, mode });
    if (mode === 'type') t = addUndefined(t, x.optional);
    return { ...x, typeAnnotation: { ...x.typeAnnotation, typeAnnotation: t } };
  };
  const ret = sig.returnType.typeAnnotation;
  return arrowSignature({
    ...sig,
    typeParameters,
    params: sig.params.map(param),
    returnType: { ...sig.returnType, typeAnnotation: rewrite(ret, { ...inner, mode: pick(ret) }) },
  }, p);
}

const isPackageFile = (file) => packageOf(file) !== null;

/**
 * The package declaration behind a name an entry re-exports from a package (`export { expect } from 'vitest'`
 * reaches Vitest's `globalExpect`), or a throw naming what could not be followed.
 */
export function packageSymbol(symbol, importingFile) {
  const entry = resolveModule(importingFile, symbol.external);
  const r = entry && resolveExport(entry, symbol.name, new Set(), true);
  if (!r || r.external || r.namespace || r.namespaceImport) fail(importingFile, `the package export ${symbol.name} from '${symbol.external}'`);
  return r;
}

export function signatureLines(symbol, publicName, { dtsDir }) {
  DTS = dtsDir;
  const value = symbol.declarations.find((d) => d.meaning !== 'Interface' && d.meaning !== 'TypeAlias');
  const what = symbol.name;
  const where = `${symbol.file} ${what}`;
  if (value.meaning === 'Class') return [`${publicName}: typeof ${symbol.name}`];
  const pkg = isPackageFile(value.file);
  const dts = moduleOf(pkg ? value.file : dtsOf(value.file));
  const found = (dts.decls.get(symbol.name) ?? []).filter((d) => d.meaning === value.meaning);
  if (!found.length) fail(where, 'a declaration missing from the emitted .d.ts');
  const p = printer();
  const base = { file: dts.file, enclosing: value.file, what, params: new Set(), dtsRoot: dtsDir };
  if (value.meaning === 'Function') {
    const written = symbol.declarations.filter((d) => d.meaning === 'Function');
    const sources = written.length > 1 ? written.filter((d) => d.node.body == null) : written;
    return found.map((d, i) => {
      const inferred = !pkg && !sources[i]?.node.returnType;
      const sig = rewriteSignature(d.node, { ...base, mode: 'reuse', returnMode: inferred ? 'inferred' : 'reuse' });
      return `${publicName}${arrowSignature(sig, p)}`;
    });
  }
  if (value.meaning === 'Variable') {
    const v = found[0].node;
    const t = v.id.typeAnnotation?.typeAnnotation;
    if (!t) {
      if (v.init?.type === 'Literal') return [`${publicName}: ${typeof v.init.value === 'string' ? JSON.stringify(v.init.value) : v.init.raw}`];
      fail(where, 'a variable with neither a type nor a literal initializer in the .d.ts');
    }
    const annotated = pkg || Boolean(value.node.id.typeAnnotation);
    // A type with call signatures prints them, one line each (TypeScript 6's generator asked for them).
    const sigs = callSignaturesOf(t, { ...base, mode: annotated ? 'reuse' : 'inferred' });
    if (sigs.length) {
      // Only a signature TypeScript 7 wrote inline into an unannotated variable's type is its own printing;
      // one reached through a declaration prints from that declaration, however the variable got its type.
      const inline = (c) => !annotated && c.ctx.file === base.file && c.sig.start >= t.start && c.sig.end <= t.end;
      return sigs.map((c) => `${publicName}${inline(c) ? arrowSignature(rewriteSignature(c.sig, { ...base, ...c.ctx, mode: 'inferred' }), p) : printCallSignature(c, base, p)}`);
    }
    return [`${publicName}: ${p(rewrite(t, { ...base, mode: annotated ? 'type' : 'inferred' }))}`];
  }
  fail(where, `a ${value.meaning}`);
}
