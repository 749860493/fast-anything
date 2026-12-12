import * as t from '@babel/types';
import type { NodePath } from '@babel/traverse';
import type { Rewrite } from '../model.js';
import { change, code, edit, type Unit, type NamedFunction, type Update } from './syntax.js';
import { repeated, indent, localName } from './membership.js';
type Patch = { source: string; rule: Rewrite };
export function localEdit(unit: Unit, fn: NamedFunction, statement: string, changes: Update[]) {
  const body = fn.path.node.body;
  const nl = unit.text.includes('\r\n') ? '\r\n' : '\n';
  if (t.isBlockStatement(body)) {
    const first = body.body[0];
    if (!first) return;
    const pad = indent(unit, first.start!);
    const before = unit.text.slice(unit.text.lastIndexOf('\n', first.start! - 1) + 1, first.start!);
    const singleLine = before.trim() !== '' && first.loc?.start.line === body.loc?.start.line;
    const block = singleLine ? statement + ' ' : statement.replaceAll('\n', nl + pad) + nl + pad;
    return edit(unit, fn, [...changes, { start: first.start!, end: first.start!, text: block }]);
  }
  if (!t.isArrowFunctionExpression(fn.path.node)) return;
  // Only wrap concise, unparenthesized arrow bodies. Preserve directives and
  // parenthesized expressions rather than guessing where to move a close paren.
  if (body.extra?.parenthesized || unit.text.slice(body.end!, fn.path.node.end!).trim()) return;
  const pad = indent(unit, fn.path.node.start!),
    inner = pad + '  ';
  return edit(unit, fn, [
    ...changes,
    { start: body.end!, end: body.end!, text: ';' + nl + pad + '}' },
    {
      start: body.start!,
      end: body.start!,
      text: '{' + nl + inner + statement.replaceAll('\n', nl + inner) + nl + inner + 'return ',
    },
  ]);
}

function constant(node: t.Node): boolean {
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node)
  )
    return true;
  if (t.isTemplateLiteral(node)) return node.expressions.length === 0;
  if (t.isObjectExpression(node))
    return node.properties.every(
      (p) => t.isObjectProperty(p) && !p.computed && !p.shorthand && constant(p.value),
    );
  if (t.isArrayExpression(node)) return node.elements.every((e) => !!e && constant(e));
  return false;
}

const intl: Record<string, string[]> = {
  NumberFormat: ['format', 'formatToParts'],
  DateTimeFormat: ['format', 'formatToParts'],
  Collator: ['compare'],
  RelativeTimeFormat: ['format', 'formatToParts'],
  ListFormat: ['format', 'formatToParts'],
  PluralRules: ['select'],
};
// Require a fixed constructor, no shadowing and an immediately invoked method.
// Caching per function invocation avoids retaining locales or data between requests.
function constructorKind(p: NodePath<t.NewExpression>) {
  const node = p.node;
  const member = p.parentPath;
  if (
    !member.isMemberExpression() ||
    member.node.object !== node ||
    member.node.computed ||
    !t.isIdentifier(member.node.property)
  )
    return;
  if (!member.parentPath.isCallExpression() || member.parentPath.node.callee !== member.node) return;
  const method = member.node.property.name;
  const args = node.arguments;
  if (t.isIdentifier(node.callee, { name: 'RegExp' }) && !p.scope.getBinding('RegExp')) {
    if (!['test', 'exec'].includes(method) || args.length > 2 || !t.isStringLiteral(args[0])) return;
    const flags = args[1];
    if (flags && (!t.isStringLiteral(flags) || /[gy]/.test(flags.value))) return;
    return 'RegExp';
  }
  if (
    !t.isMemberExpression(node.callee) ||
    node.callee.computed ||
    !t.isIdentifier(node.callee.object, { name: 'Intl' }) ||
    p.scope.getBinding('Intl')
  )
    return;
  const key = node.callee.property;
  if (!t.isIdentifier(key) || !Object.hasOwn(intl, key.name) || !intl[key.name]?.includes(method)) return;
  if (args.length > 2 || !args.every(constant)) return;
  return 'Intl.' + key.name;
}
export function reuseConstructor(unit: Unit, fn: NamedFunction) {
  const out: Patch[] = [];
  fn.path.traverse({
    NewExpression(p) {
      if (!repeated(p, fn.path)) return;
      const kind = constructorKind(p);
      if (!kind) return;
      const name = localName(unit, kind === 'RegExp' ? 'pattern' : 'formatter');
      const type = /\.[cm]?tsx?$/i.test(unit.file) ? ': ' + kind + ' | undefined' : '';
      const source = localEdit(unit, fn, 'let ' + name + type + ';', [
        change(p.node, '(' + name + ' ??= ' + code(unit, p.node) + ')'),
      ]);
      if (!source) return;
      out.push({
        source,
        rule: {
          id: 'reuse-constructor',
          strategy: 'cache',
          title: 'Reuse ' + kind + ' inside the loop',
          line: p.node.loc!.start.line,
          reason: 'Construct the same ' + kind + ' lazily once per call, with no cross-request state.',
        },
      });
    },
  });
  return out;
}

export function readonlyArray(id: t.Identifier) {
  const annotation = id.typeAnnotation;
  if (!t.isTSTypeAnnotation(annotation)) return false;
  const tnode = annotation.typeAnnotation;
  return (
    (t.isTSTypeOperator(tnode) && tnode.operator === 'readonly' && t.isTSArrayType(tnode.typeAnnotation)) ||
    (t.isTSTypeReference(tnode) && t.isIdentifier(tnode.typeName, { name: 'ReadonlyArray' }))
  );
}
export function immediateCallback(ref: NodePath, fn: NamedFunction) {
  const cb = ref.getFunctionParent();
  if (!cb || !cb.isArrowFunctionExpression() || cb.node.async) return;
  const call = cb.parentPath;
  if (
    !call.isCallExpression() ||
    call.getFunctionParent() !== fn.path ||
    call.node.arguments[0] !== cb.node
  )
    return;
  const method = call.node.callee;
  if (
    !t.isMemberExpression(method) ||
    method.computed ||
    !t.isIdentifier(method.property) ||
    !['map', 'filter', 'some', 'every', 'find', 'findIndex', 'flatMap'].includes(method.property.name)
  )
    return;
  return cb;
}

export function directResult(fn: NamedFunction, expr: t.Expression) {
  const body = fn.path.node.body;
  return (
    body === expr ||
    (t.isBlockStatement(body) &&
      body.body.length === 1 &&
      t.isReturnStatement(body.body[0]) &&
      body.body[0].argument === expr)
  );
}

/** Two read-only arrays, e.g. records.filter(r => allowed.includes(r.id)). */
export function readonlyMembership(unit: Unit, fn: NamedFunction) {
  const out: Patch[] = [];
  if (['Set', 'Array', 'Symbol'].some((name) => fn.path.scope.getBinding(name))) return out;
  for (const param of fn.path.node.params) {
    if (!t.isIdentifier(param) || !readonlyArray(param)) continue;
    const binding = fn.path.scope.getBinding(param.name);
    if (!binding?.constant || binding.referencePaths.length !== 1) continue;
    const name = localName(unit, param.name + 'Index');
    const changes: Update[] = [];
    for (const reference of binding.referencePaths) {
      const cb = immediateCallback(reference, fn);
      const member = reference.parentPath;
      if (
        !cb ||
        !member?.isMemberExpression() ||
        member.node.object !== reference.node ||
        member.node.computed ||
        !t.isIdentifier(member.node.property, { name: 'includes' })
      )
        break;
      const iteration = cb.parentPath.node;
      if (
        !t.isCallExpression(iteration) ||
        !t.isMemberExpression(iteration.callee) ||
        !t.isIdentifier(iteration.callee.object)
      )
        break;
      if (!directResult(fn, iteration)) break;
      const input = fn.path.scope.getBinding(iteration.callee.object.name);
      if (!input?.constant || input.kind !== 'param') break;
      const call = member.parentPath;
      if (!call.isCallExpression() || call.node.callee !== member.node || call.node.arguments.length !== 1)
        break;
      const arg = call.node.arguments[0];
      if (
        !t.isIdentifier(arg) &&
        !(t.isMemberExpression(arg) && t.isIdentifier(arg.object) && !arg.computed)
      )
        break;
      // Exclude callbacks that may mutate the list indirectly.
      if (
        cb.node.body !== call.node &&
        !(t.isUnaryExpression(cb.node.body, { operator: '!' }) && cb.node.body.argument === call.node)
      )
        break;
      const fallback = code(unit, call.node);
      changes.push(change(call.node, `(${name}?.has(${code(unit, arg)}) ?? ${fallback})`));
    }
    if (changes.length !== binding.referencePaths.length) continue;
    const decl = `const ${name} = Array.isArray(${param.name}) && ${param.name}.includes === Array.prototype.includes
  && ${param.name}[Symbol.iterator] === Array.prototype[Symbol.iterator]
  ? new Set(${param.name})
  : undefined;`;
    const source = localEdit(unit, fn, decl, changes);
    if (source)
      out.push({
        source,
        rule: {
          id: 'readonly-membership',
          strategy: 'algorithm',
          title: 'Index the ' + param.name + ' filter',
          reason:
            'Reuse a membership index for the read-only array. Retain the original path for a custom includes method.',
          line: param.loc!.start.line,
        },
      });
  }
  return out;
}
