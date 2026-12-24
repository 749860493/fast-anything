import { parse } from '@babel/parser';
import traverse, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import type { Adapter, Binding, Shape } from './types.js';
import { scripts, type Script } from './components/blocks.js';
import { componentEntry } from './components/runtime.js';

type Candidate = {
  binding: Binding;
  block: Script;
  params: string[];
  types: string[];
  unit: boolean;
  start: number;
  end: number;
};

function parameter(type: t.TSType | undefined): string | undefined {
  if (!type || t.isTSAnyKeyword(type) || t.isTSUnknownKeyword(type)) return 'json';
  if (t.isTSNumberKeyword(type)) return 'number';
  if (t.isTSStringKeyword(type)) return 'string';
  if (t.isTSBooleanKeyword(type)) return 'boolean';
  if (t.isTSTypeOperator(type) && type.operator === 'readonly') return parameter(type.typeAnnotation);
  const elem = t.isTSArrayType(type)
    ? type.elementType
    : t.isTSTypeReference(type) &&
        t.isIdentifier(type.typeName) &&
        ['Array', 'ReadonlyArray'].includes(type.typeName.name)
      ? type.typeArguments?.params[0]
      : undefined;
  if (elem) {
    const item = parameter(elem);
    // A list of lists, and of the file's own types, is checked as data only.
    return item && !item.endsWith('[]') ? item + '[]' : item && 'json[]';
  }
  // Interfaces, aliases, literals and unions travel as JSON. The recorder refuses, at run time,
  // whatever is not plain data: class instances, proxies, getters and cycles.
  if (t.isTSTypeReference(type)) {
    const name = t.isIdentifier(type.typeName) ? type.typeName.name : '';
    return ['Promise', 'Function'].includes(name) ? undefined : 'json';
  }
  if (t.isTSTypeLiteral(type) || t.isTSTupleType(type) || t.isTSLiteralType(type)) return 'json';
  if (t.isTSNullKeyword(type) || t.isTSUndefinedKeyword(type)) return 'json';
  if (t.isTSUnionType(type) && type.types.every((x) => parameter(x))) return 'json';
}
const shapes: Record<string, Shape> = {
  number: 'float',
  boolean: 'bool',
  string: 'string',
  'string[]': 'strings',
};

function candidate(path: NodePath<t.Function>, block: Script): Candidate | undefined {
  const fn = path.node;
  if (fn.async || fn.generator || fn.typeParameters || fn.params.length > 32) return;
  let declaration: NodePath = path,
    id: t.Identifier | undefined;
  if (t.isFunctionDeclaration(fn)) id = fn.id ?? undefined;
  else if (t.isArrowFunctionExpression(fn) || (t.isFunctionExpression(fn) && !fn.id)) {
    const variable = path.parentPath;
    if (!variable?.isVariableDeclarator() || !t.isIdentifier(variable.node.id)) return;
    if (
      !variable.parentPath?.isVariableDeclaration({ kind: 'const' }) ||
      variable.parentPath.node.declarations.length !== 1
    )
      return;
    id = variable.node.id;
    declaration = variable.parentPath;
  }
  if (!id || !/^[_A-Za-z][_A-Za-z0-9]*$/.test(id.name)) return;
  if (declaration.parentPath?.isExportDeclaration()) declaration = declaration.parentPath;
  if (!declaration.parentPath?.isProgram()) return;
  const binding = path.scope.getBinding(id.name);
  if (!binding?.constant || binding.identifier !== id) return;
  const params: string[] = [],
    types: string[] = [];
  for (const p of fn.params) {
    if (!t.isIdentifier(p) || p.optional || p.name === id.name || !/^[a-zA-Z_]\w*$/.test(p.name)) return;
    const type = parameter(
      t.isTSTypeAnnotation(p.typeAnnotation) ? p.typeAnnotation.typeAnnotation : undefined,
    );
    if (!type) return;
    params.push(p.name);
    types.push(type);
  }
  const returnType = t.isTSTypeAnnotation(fn.returnType) ? fn.returnType.typeAnnotation : undefined;
  if (t.isTSTypeReference(returnType) && t.isIdentifier(returnType.typeName, { name: 'Promise' })) return;
  let unsafe = false,
    hasValue = !t.isBlockStatement(fn.body);
  path.traverse({
    Function(p) {
      if (!p.isArrowFunctionExpression()) p.skip();
    },
    ReturnStatement(p) {
      if (p.getFunctionParent() === path && p.node.argument) hasValue = true;
    },
    ThisExpression() {
      unsafe = true;
    },
    Super() {
      unsafe = true;
    },
    MetaProperty() {
      unsafe = true;
    },
    ReferencedIdentifier(p) {
      if (['arguments', 'eval', 'Function'].includes(p.node.name)) unsafe = true;
    },
  });
  if (unsafe) return;
  const body = fn.body;
  const start = t.isBlockStatement(body) ? (body.directives.at(-1)?.end ?? body.start! + 1) : body.start!;
  const end = t.isBlockStatement(body) ? start : body.end!;
  const header = block.code.slice(declaration.node.start!, body.start!).replace(/\s+/g, '');
  return {
    block,
    params,
    types,
    unit: !hasValue || t.isTSVoidKeyword(returnType),
    start: block.start + start,
    end: block.start + end,
    binding: {
      name: id.name,
      line: block.line + id.loc!.start.line - 1,
      parameters: types.map((type) => shapes[type] ?? 'json'),
      signature: [block.context, block.typed ? 'ts' : 'js', fn.type, header].join('|'),
    },
  };
}

function inspect(text: string, file: string): Candidate[] {
  if (!/\.(?:vue|svelte)$/i.test(file)) return [];
  const found: Candidate[] = [],
    counts = new Map<string, number>(),
    seen = new Set<t.Node>();
  try {
    for (const block of scripts(text, /\.vue$/i.test(file))) {
      const ast = parse(block.code, {
        sourceType: 'module',
        plugins: block.typed ? ['typescript'] : [],
        createParenthesizedExpressions: true,
      });
      traverse(ast, {
        Scope(p) {
          for (const [name, binding] of Object.entries(p.scope.bindings)) {
            if (seen.has(binding.identifier)) continue;
            seen.add(binding.identifier);
            counts.set(name, (counts.get(name) ?? 0) + 1);
          }
        },
        TSDeclareFunction(p) {
          if (p.node.id) counts.set(p.node.id.name, 2);
        },
        Function(path) {
          const site = candidate(path, block);
          if (site) found.push(site);
        },
      });
    }
  } catch {
    return [];
  }
  if (counts.has('globalThis')) return [];
  return found.filter((c) => counts.get(c.binding.name) === 1);
}

export const component: Adapter = {
  languages: ['vue', 'svelte'],
  discover(text, file) {
    return inspect(text, file).map((c) => c.binding);
  },
  instrument(text, file, target, mode) {
    const c = inspect(text, file).find(
      ({ binding: b }) =>
        b.name === target.name &&
        b.line === target.line &&
        b.signature === target.signature &&
        b.parameters.join() === target.parameters.join() &&
        !target.parameterLengths,
    );
    if (!c) return;
    const injection = componentEntry(c.binding.name, c.params, c.types, c.unit, c.block.typed, mode);
    const original = text.slice(c.start, c.end);
    const replacement = original
      ? '{\n' + injection + '\nreturn (' + original + ');\n}'
      : '\n' + injection + '\n';
    return text.slice(0, c.start) + replacement + text.slice(c.end);
  },
};
