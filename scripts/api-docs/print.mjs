/**
 * Type syntax printed the way TypeScript's emitter prints a type node with `EmitFlags.SingleLine`: one line,
 * `{ a: A; b?: B; }` for a type literal, `<T>(x: T) => R` for a function type, string literals in double
 * quotes, and the parentheses TypeScript's parenthesizer adds (rolldown's parser drops parenthesized types,
 * so they are put back by the same precedence rules, scripts noted beside each).
 *
 * Anything without a case here throws: a construct the reference has never printed is a construct nobody has
 * checked against TypeScript 6's output.
 */

const fail = (what) => {
  throw new Error(`[generate-api-docs] the type construct ${what} is not printed; extend scripts/api-docs/print.mjs`);
};

const KEYWORDS = {
  TSAnyKeyword: 'any', TSUnknownKeyword: 'unknown', TSNeverKeyword: 'never', TSVoidKeyword: 'void', TSUndefinedKeyword: 'undefined',
  TSNullKeyword: 'null', TSStringKeyword: 'string', TSNumberKeyword: 'number', TSBooleanKeyword: 'boolean', TSBigIntKeyword: 'bigint',
  TSSymbolKeyword: 'symbol', TSObjectKeyword: 'object', TSIntrinsicKeyword: 'intrinsic', TSThisType: 'this',
};

const ESCAPES = { 8: '\\b', 9: '\\t', 10: '\\n', 11: '\\v', 12: '\\f', 13: '\\r', 34: '\\"', 92: '\\\\', 133: '\\u0085', 8232: '\\u2028', 8233: '\\u2029' };
/** TypeScript's `escapeString` for a double-quoted literal, never escaping non-ASCII (the printer's NeverAsciiEscape). */
export function quote(value) {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 13 && value.charCodeAt(i + 1) === 10) {
      out += '\\r\\n';
      i++;
    } else if (ESCAPES[c]) out += ESCAPES[c];
    else if (c === 0) out += /[0-9]/.test(value[i + 1] ?? '') ? '\\x00' : '\\0';
    else if (c < 32) out += `\\u${c.toString(16).toUpperCase().padStart(4, '0')}`;
    else out += value[i];
  }
  return `${out}"`;
}

// Parenthesizer rules (factory.ts parenthesizerRules), by the node types rolldown gives them.
const isFn = (n) => n.type === 'TSFunctionType' || n.type === 'TSConstructorType';
const checkType = (n) => isFn(n) || n.type === 'TSConditionalType';
const unionMember = (n) => n.type === 'TSUnionType' || n.type === 'TSIntersectionType' || checkType(n);
const intersectionMember = unionMember;
const operandOfTypeOperator = (n) => n.type === 'TSIntersectionType' || intersectionMember(n);
const nonArrayOfPostfix = (n) => n.type === 'TSInferType' || n.type === 'TSTypeOperator' || n.type === 'TSTypeQuery' || operandOfTypeOperator(n);
const wrap = (text, needs) => (needs ? `(${text})` : text);

const nameText = (n) => {
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'TSQualifiedName') return `${nameText(n.left)}.${nameText(n.right)}`;
  if (n.type === 'ThisExpression') return 'this';
  fail(`name ${n.type}`);
};

const keyText = (m) => {
  if (m.computed) return `[${expressionText(m.key)}]`;
  if (m.key.type === 'Identifier') return m.key.name;
  if (m.key.type === 'Literal') return typeof m.key.value === 'string' ? quote(m.key.value) : String(m.key.raw);
  fail(`member key ${m.key.type}`);
};

const expressionText = (e) => {
  if (e.type === 'Identifier') return e.name;
  if (e.type === 'MemberExpression' && !e.computed) return `${expressionText(e.object)}.${e.property.name}`;
  fail(`computed key ${e.type}`);
};

export function typeArgs(params, p) {
  if (!params?.params?.length) return '';
  return `<${params.params.map((t, i) => wrap(p(t), i === 0 && isFn(t) && t.typeParameters)).join(', ')}>`;
}

export function typeParams(decl, p) {
  if (!decl?.params?.length) return '';
  return `<${decl.params.map((tp) => {
    let s = `${tp.const ? 'const ' : ''}${tp.in ? 'in ' : ''}${tp.out ? 'out ' : ''}${tp.name.name}`;
    if (tp.constraint) s += ` extends ${p(tp.constraint)}`;
    if (tp.default) s += ` = ${p(tp.default)}`;
    return s;
  }).join(', ')}>`;
}

const annotation = (a) => a?.typeAnnotation;

export function paramText(param, p) {
  if (param.type === 'RestElement') return `...${bindingText(param.argument)}${param.typeAnnotation ? `: ${p(annotation(param.typeAnnotation))}` : ''}`;
  if (param.type === 'TSParameterProperty') fail('a parameter property');
  return `${bindingText(param)}${param.optional ? '?' : ''}${param.typeAnnotation ? `: ${p(annotation(param.typeAnnotation))}` : ''}`;
}

function bindingText(b) {
  if (b.type === 'Identifier') return b.name;
  if (b.type === 'ObjectPattern') {
    if (!b.properties.length) return '{}';
    return `{ ${b.properties.map((pr) => {
      if (pr.type === 'RestElement') return `...${bindingText(pr.argument)}`;
      const key = pr.key.type === 'Identifier' ? pr.key.name : fail('a computed binding key');
      return pr.shorthand ? key : `${key}: ${bindingText(pr.value)}`;
    }).join(', ')} }`;
  }
  if (b.type === 'ArrayPattern') return `[${b.elements.map((e) => (e ? bindingText(e) : '')).join(', ')}]`;
  if (b.type === 'AssignmentPattern') return bindingText(b.left);
  fail(`binding ${b.type}`);
}

/** `(a: A, b?: B)` for a parameter list. */
export const paramsText = (params, p) => `(${params.map((x) => paramText(x, p)).join(', ')})`;

function returnText(rt, p) {
  const t = annotation(rt);
  if (!t) fail('a signature without a return type');
  return p(t);
}

function memberText(m, p) {
  switch (m.type) {
    case 'TSPropertySignature':
      return `${m.readonly ? 'readonly ' : ''}${keyText(m)}${m.optional ? '?' : ''}${m.typeAnnotation ? `: ${p(annotation(m.typeAnnotation))}` : ''};`;
    case 'TSMethodSignature': {
      const prefix = m.kind === 'get' ? 'get ' : m.kind === 'set' ? 'set ' : '';
      const ret = m.returnType ? `: ${returnText(m.returnType, p)}` : '';
      return `${prefix}${keyText(m)}${m.optional ? '?' : ''}${typeParams(m.typeParameters, p)}${paramsText(m.params, p)}${ret};`;
    }
    case 'TSIndexSignature':
      return `${m.readonly ? 'readonly ' : ''}[${m.parameters.map((x) => paramText(x, p)).join(', ')}]: ${p(annotation(m.typeAnnotation))};`;
    case 'TSCallSignatureDeclaration':
      return `${typeParams(m.typeParameters, p)}${paramsText(m.params, p)}: ${returnText(m.returnType, p)};`;
    case 'TSConstructSignatureDeclaration':
      return `new ${typeParams(m.typeParameters, p)}${paramsText(m.params, p)}: ${returnText(m.returnType, p)};`;
  }
  fail(`member ${m.type}`);
}

/**
 * A printer over `node`, with `hook(node, print)` consulted first at every type node: a hook returning a
 * string replaces that node's text, which is how the type-mode rules (scripts/api-docs/types.mjs) rewrite
 * a reference without copying this switch.
 */
export function printer(hook) {
  const p = (n) => {
    const hooked = hook?.(n, p);
    if (hooked !== undefined) return hooked;
    if (KEYWORDS[n.type]) return KEYWORDS[n.type];
    switch (n.type) {
      case 'TSTypeReference':
        return `${nameText(n.typeName)}${typeArgs(n.typeArguments, p)}`;
      case 'TSUnionType':
        return n.types.map((t) => wrap(p(t), unionMember(t))).join(' | ');
      case 'TSIntersectionType':
        return n.types.map((t) => wrap(p(t), intersectionMember(t))).join(' & ');
      case 'TSArrayType':
        return `${wrap(p(n.elementType), nonArrayOfPostfix(n.elementType))}[]`;
      case 'TSIndexedAccessType':
        return `${wrap(p(n.objectType), nonArrayOfPostfix(n.objectType))}[${p(n.indexType)}]`;
      case 'TSTypeOperator': {
        const t = n.typeAnnotation;
        const needs = n.operator === 'readonly' ? t.type === 'TSTypeOperator' || operandOfTypeOperator(t) : operandOfTypeOperator(t);
        return `${n.operator} ${wrap(p(t), needs)}`;
      }
      case 'TSLiteralType': {
        const l = n.literal;
        if (l.type === 'Literal') return typeof l.value === 'string' ? quote(l.value) : typeof l.value === 'boolean' ? String(l.value) : String(l.raw);
        if (l.type === 'UnaryExpression' && l.operator === '-') return `-${l.argument.raw}`;
        if (l.type === 'TemplateLiteral' && !l.expressions.length) return quote(l.quasis[0].value.cooked);
        return fail(`literal ${l.type}`);
      }
      case 'TSTemplateLiteralType':
        return `\`${n.quasis.map((q, i) => q.value.raw + (i < n.types.length ? `\${${p(n.types[i])}}` : '')).join('')}\``;
      case 'TSFunctionType':
        return `${typeParams(n.typeParameters, p)}${paramsText(n.params, p)} => ${returnText(n.returnType, p)}`;
      case 'TSConstructorType':
        return `${n.abstract ? 'abstract ' : ''}new ${typeParams(n.typeParameters, p)}${paramsText(n.params, p)} => ${returnText(n.returnType, p)}`;
      case 'TSTypeLiteral':
        return n.members.length ? `{ ${n.members.map((m) => memberText(m, p)).join(' ')} }` : '{}';
      case 'TSTupleType':
        return `[${n.elementTypes.map((e) => p(e)).join(', ')}]`;
      case 'TSNamedTupleMember':
        return `${n.label.name}${n.optional ? '?' : ''}: ${p(n.elementType)}`;
      case 'TSOptionalType':
        return `${wrap(p(n.typeAnnotation), nonArrayOfPostfix(n.typeAnnotation))}?`;
      case 'TSRestType':
        return `...${p(n.typeAnnotation)}`;
      case 'TSConditionalType':
        return `${wrap(p(n.checkType), checkType(n.checkType))} extends ${wrap(p(n.extendsType), n.extendsType.type === 'TSConditionalType')} ? ${p(n.trueType)} : ${p(n.falseType)}`;
      case 'TSInferType':
        return `infer ${n.typeParameter.name.name}${n.typeParameter.constraint ? ` extends ${p(n.typeParameter.constraint)}` : ''}`;
      case 'TSMappedType': {
        const ro = n.readonly === true ? 'readonly ' : n.readonly === '+' ? '+readonly ' : n.readonly === '-' ? '-readonly ' : '';
        const q = n.optional === true ? '?' : n.optional === '+' ? '+?' : n.optional === '-' ? '-?' : '';
        const as = n.nameType ? ` as ${p(n.nameType)}` : '';
        return `{ ${ro}[${n.key.name} in ${p(n.constraint)}${as}]${q}: ${n.typeAnnotation ? p(n.typeAnnotation) : 'any'}; }`;
      }
      case 'TSTypeQuery':
        return `typeof ${n.exprName.type === 'TSImportType' ? p(n.exprName) : nameText(n.exprName)}${typeArgs(n.typeArguments, p)}`;
      case 'TSImportType':
        if (n.options) fail('import() type options');
        return `import(${quote(n.source.value)})${n.qualifier ? `.${nameText(n.qualifier)}` : ''}${typeArgs(n.typeArguments, p)}`;
      case 'TSTypePredicate': {
        const name = n.parameterName.type === 'TSThisType' ? 'this' : n.parameterName.name;
        const t = n.typeAnnotation ? ` is ${p(annotation(n.typeAnnotation))}` : '';
        return `${n.asserts ? 'asserts ' : ''}${name}${t}`;
      }
    }
    fail(n.type);
  };
  return p;
}

/** `<T>(a: A) => R`: a signature (function, call signature, method) in arrow style. */
export function arrowSignature(sig, p) {
  return `${typeParams(sig.typeParameters, p)}${paramsText(sig.params, p)} => ${returnText(sig.returnType, p)}`;
}
