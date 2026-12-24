import * as t from '@babel/types';
import type { Rewrite } from '../model.js';
import { edit, typedFile, type Unit, type NamedFunction } from './syntax.js';
import { indent, localName } from './membership.js';

function step(statement?: t.Statement) {
  if (!t.isExpressionStatement(statement)) return;
  const write = statement.expression;
  if (t.isUpdateExpression(write) && t.isIdentifier(write.argument))
    return { name: write.argument.name, forward: write.operator === '++', write };
  if (
    t.isAssignmentExpression(write) &&
    t.isIdentifier(write.left) &&
    ['+=', '-='].includes(write.operator) &&
    t.isNumericLiteral(write.right, { value: 1 })
  )
    return { name: write.left.name, forward: write.operator === '+=', write };
}

function item(node: t.Node) {
  if (
    t.isMemberExpression(node) &&
    node.computed &&
    t.isIdentifier(node.object) &&
    t.isIdentifier(node.property)
  )
    return { name: node.object.name, index: node.property.name };
}

// A match can store its position. Leave the exact statement, including any comments,
// in place so the same setter sees the same sequence of values.
function storesPosition(statement: t.Statement, i: string, j: string) {
  if (t.isIfStatement(statement) && !statement.alternate && t.isIdentifier(statement.test)) {
    const body = statement.consequent;
    if (t.isBlockStatement(body) && body.body.length === 1) statement = body.body[0]!;
    else statement = body;
  }
  if (!t.isExpressionStatement(statement)) return false;
  const store = statement.expression;
  return (
    t.isAssignmentExpression(store, { operator: '=' }) &&
    item(store.left)?.index === i &&
    t.isIdentifier(store.right, { name: j })
  );
}

// All new reads must be initialized before the loop. A write anywhere in a closure
// invalidates the guard, even if the outer function never appears to assign the name.
function local(
  fn: NamedFunction,
  loop: t.WhileStatement,
  name: string,
  kind: 'string' | 'number',
  write?: t.Node,
) {
  const binding = fn.path.scope.getBinding(name);
  if (!binding || binding.scope !== fn.path.scope) return false;
  if (binding.kind !== 'param') {
    const path = binding.path;
    if (
      !path.isVariableDeclarator() ||
      !path.node.init ||
      !t.isIdentifier(path.node.id) ||
      path.parentPath.parentPath?.node !== fn.path.node.body ||
      path.node.end! > loop.start!
    )
      return false;
  }
  const type = binding.identifier.typeAnnotation;
  if (
    t.isTSTypeAnnotation(type) &&
    !(kind === 'string'
      ? t.isTSStringKeyword(type.typeAnnotation)
      : t.isTSNumberKeyword(type.typeAnnotation))
  )
    return false;
  return write
    ? binding.kind !== 'const' &&
        binding.constantViolations.length === 1 &&
        binding.constantViolations[0]!.node === write
    : binding.constant;
}

function rewrite(unit: Unit, fn: NamedFunction, loop: t.WhileStatement) {
  const body = loop.body;
  if (
    !t.isBlockStatement(body) ||
    body.body.length !== 2 ||
    !t.isLogicalExpression(loop.test, { operator: '&&' })
  )
    return;
  const condition = body.body[0];
  if (
    !t.isIfStatement(condition) ||
    condition.alternate ||
    !t.isBinaryExpression(condition.test, { operator: '===' }) ||
    !t.isBlockStatement(condition.consequent)
  )
    return;
  const actions = condition.consequent.body;
  const patternStep = step(actions.at(-1)),
    textStep = step(body.body[1]);
  if (!patternStep || !textStep || patternStep.forward !== textStep.forward) return;
  const i = patternStep.name,
    j = textStep.name,
    forward = patternStep.forward;
  if (i === j || actions.length > 2 || (actions.length === 2 && !storesPosition(actions[0]!, i, j))) return;
  const operands = [item(condition.test.left), item(condition.test.right)];
  const pattern = operands.find((x) => x?.index === i)?.name;
  const text = operands.find((x) => x?.index === j)?.name;
  if (
    !pattern ||
    !text ||
    pattern === text ||
    !local(fn, loop, pattern, 'string') ||
    !local(fn, loop, text, 'string') ||
    !local(fn, loop, i, 'number', patternStep.write) ||
    !local(fn, loop, j, 'number', textStep.write)
  )
    return;

  const checks = [
    'typeof ' + pattern + " === 'string' && typeof " + text + " === 'string'",
    'Number.isInteger(' + i + ') && ' + i + (forward ? ' >= 0' : ' < ' + pattern + '.length'),
    'Number.isInteger(' + j + ') && ' + j + (forward ? ' >= 0' : ' < ' + text + '.length'),
  ];
  // Require the searched window to reach the end (or the start for a reverse scan).
  // Never perform an unbounded search on a caller's short slice of a very large input.
  const seen = new Set<string>();
  for (const bound of [loop.test.left, loop.test.right]) {
    if (!t.isBinaryExpression(bound, { operator: forward ? '<' : '>=' }) || !t.isIdentifier(bound.left))
      return;
    const index = bound.left.name,
      limit = bound.right;
    const value = index === i ? pattern : index === j ? text : undefined;
    if (!value || seen.has(index)) return;
    seen.add(index);
    if (
      forward &&
      t.isMemberExpression(limit) &&
      !limit.computed &&
      t.isIdentifier(limit.object, { name: value }) &&
      t.isIdentifier(limit.property, { name: 'length' })
    )
      continue;
    if (!forward && t.isNumericLiteral(limit, { value: 0 })) continue;
    if (!t.isIdentifier(limit) || !local(fn, loop, limit.name, 'number')) return;
    if (index === j) checks.push(limit.name + ' === ' + (forward ? text + '.length' : '0'));
    else
      checks.push(
        'Number.isInteger(' +
          limit.name +
          ') && ' +
          limit.name +
          (forward ? ' <= ' + pattern + '.length' : ' >= 0'),
      );
  }

  const allowed = localName(unit, 'canSearch'),
    found = localName(unit, 'matchIndex');
  if ([allowed, found].some((name) => fn.path.scope.hasBinding(name) || fn.path.scope.hasGlobal(name)))
    return;
  const nl = unit.text.includes('\r\n') ? '\r\n' : '\n';
  const base = indent(unit, loop.start!),
    inner = indent(unit, condition.start!);
  const tab = inner.startsWith(base) && inner !== base ? inner.slice(base.length) : '  ';
  const guard = 'const ' + allowed + ' = ' + checks.join(' &&' + nl + base + tab) + ';' + nl + base;
  const seek = forward ? 'indexOf' : 'lastIndexOf';
  const key = pattern + '[' + i + ']' + (typedFile.test(unit.file) ? '!' : '');
  const next = text + '.' + seek + '(' + key + ', ' + j + (forward ? ' + 1' : ' - 1') + ')';
  // This executes only after a miss. String#lastIndexOf clamps -1 to zero, which
  // is safe here because a mismatch at position zero was just established.
  const jump = forward
    ? [`const ${found} = ${next};`, `${j} = ${found} < 0 ? ${text}.length : ${found};`]
    : [`${j} = ${next};`];
  const skip = [
    ` else if (${allowed}) {`,
    ...jump.map((line) => inner + tab + line),
    inner + tab + 'continue;',
    inner + '}',
  ].join(nl);
  const at = condition.consequent.end!;
  const source = edit(unit, fn, [
    { start: loop.start!, end: loop.start!, text: guard },
    { start: at, end: at, text: skip },
  ]);
  if (source)
    return {
      source,
      rule: {
        id: 'string-scan',
        strategy: 'algorithm',
        title: 'Skip mismatches with ' + seek,
        line: loop.loc!.start.line,
        reason:
          'On a mismatch, use a UTF-16 string search to reach the next candidate. Preserve matched positions and the original loop for non-strings and partial search windows.',
      },
    };
}

export function stringScan(unit: Unit, fn: NamedFunction) {
  const out: { source: string; rule: Rewrite }[] = [];
  if (
    !t.isBlockStatement(fn.path.node.body) ||
    !fn.path.node.body.body.some((statement) => t.isWhileStatement(statement)) ||
    fn.path.scope.getBinding('Number') ||
    fn.path.findParent((p) => p.isWithStatement()) ||
    /\b(?:arguments|eval)\b/.test(unit.text.slice(fn.path.node.start!, fn.path.node.end!)) ||
    /\bString\s*(?:\.\s*prototype\b|\[\s*['"]prototype['"]\s*\])|\bNumber(?:\s*\.\s*isInteger)?\s*=(?!=)/.test(
      unit.text,
    )
  )
    return out;
  for (const loop of fn.path.node.body.body) {
    if (!t.isWhileStatement(loop)) continue;
    const result = rewrite(unit, fn, loop);
    if (result) out.push(result);
  }
  return out;
}
