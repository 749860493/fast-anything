import type { NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import type { Rewrite } from '../model.js';
import { indent } from './membership.js';
import type { LiteralSplit } from './prefix.js';
import { change, code, edit, typedFile, type NamedFunction, type Unit } from './syntax.js';

// Keep references intact when a custom split returns an object. In particular
// .length may be writable, deletable or a method that observes its receiver.
function valueRead(path: NodePath) {
  const parent = path.parentPath;
  if (!parent) return false;
  // Starting a statement with '(' could join it to the preceding line.
  if (path.findParent((p) => p.isExpressionStatement() && p.node.start === path.node.start)) return false;
  const node = path.node;
  return (
    parent.isReturnStatement() ||
    parent.isBinaryExpression() ||
    parent.isLogicalExpression() ||
    parent.isArrayExpression() ||
    parent.isTemplateLiteral() ||
    (parent.isCallExpression() && parent.node.callee !== node) ||
    (parent.isObjectProperty() && parent.node.value === node && parent.parentPath.isObjectExpression()) ||
    (parent.isVariableDeclarator() && parent.node.init === node) ||
    (parent.isArrowFunctionExpression() && parent.node.body === node) ||
    (parent.isAssignmentExpression() && parent.node.right === node)
  );
}

function lastField(use: NodePath<t.MemberExpression>) {
  const call = use.parentPath;
  if (!call.isCallExpression() || call.node.callee !== use.node || call.node.typeArguments) return;
  const args = call.node.arguments;
  if (t.isIdentifier(use.node.property, { name: 'pop' }) && !args.length) return call;
  if (
    t.isIdentifier(use.node.property, { name: 'at' }) &&
    args.length === 1 &&
    t.isUnaryExpression(args[0], { operator: '-' }) &&
    t.isNumericLiteral(args[0].argument, { value: 1 })
  )
    return call;
}

// Start at one field, including for the empty string. Advance by the full UTF-16
// delimiter length for non-overlapping matches and honor split's default limit.
function countFields(unit: Unit, split: LiteralSplit) {
  const delimiter = code(unit, split.delimiter);
  const base = indent(unit, split.path.node.start!);
  const tab = base.includes('\t') ? '\t' : '  ';
  const param = typedFile.test(unit.file) ? 'input: string' : 'input';
  return [
    '((' + param + ') => {',
    tab + 'let fields = 1;',
    tab + 'let offset = input.indexOf(' + delimiter + ');',
    tab + 'while (offset !== -1 && fields < 0xffffffff) {',
    tab + tab + 'fields++;',
    tab + tab + 'offset = input.indexOf(' + delimiter + ', offset + ' + split.delimiter.value.length + ');',
    tab + '}',
    tab + 'return fields;',
    '})(' + split.name + ')',
  ].join((unit.text.includes('\r\n') ? '\r\n' : '\n') + base);
}

export function splitResults(unit: Unit, fn: NamedFunction, splits: LiteralSplit[]) {
  const out: { source: string; rule: Rewrite }[] = [];
  for (const split of splits) {
    const { path, name, guard, delimiter } = split;
    const use = path.parentPath;
    if (!use.isMemberExpression() || use.node.object !== path.node || use.node.computed) continue;
    const count = t.isIdentifier(use.node.property, { name: 'length' });
    // A reverse search for a longer separator can overlap the last forward
    // match (e.g. 'aaa'.split('aa')). A single code unit cannot overlap.
    const result = count ? use : delimiter.value.length === 1 ? lastField(use) : undefined;
    if (!result || !valueRead(result)) continue;
    const fast = count
      ? countFields(unit, split)
      : name + '.slice(' + name + '.lastIndexOf(' + code(unit, delimiter) + ') + 1)';
    // Preserve the entire original expression for every non-string, including
    // proxies. Conditional branches are excluded by valueRead on the next scan.
    const original = code(unit, result.node);
    const replacement = '(typeof ' + guard + " !== 'string' ? " + original + ' : ' + fast + ')';
    const source = edit(unit, fn, [change(result.node, replacement)]);
    if (!source) continue;
    out.push({
      source,
      rule: {
        id: count ? 'split-count' : 'split-suffix',
        strategy: 'algorithm',
        title:
          (count ? 'Count fields separated by ' : 'Read the suffix after the last ') +
          JSON.stringify(delimiter.value),
        line: path.node.loc!.start.line,
        reason: count
          ? 'Count non-overlapping separators on primitive strings without building an array of fields. Keep the original split for other receivers.'
          : 'Find the last separator on primitive strings and slice once. Keep the original call for other receivers.',
      },
    });
  }
  return out;
}
