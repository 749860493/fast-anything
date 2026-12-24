import * as t from '@babel/types';
import type { Rewrite } from '../model.js';
import { change, code, edit, type NamedFunction, type Unit } from './syntax.js';

type Patch = { source: string; rule: Rewrite };

// Moving the addition into the loop is safe only when the pushed value is
// already a number. Adding an object could trigger a later valueOf, and a
// BigInt would only have thrown after the original loop finished.
function arithmetic(node: t.Node): 'number' | 'unknown' | undefined {
  if (t.isNumericLiteral(node)) return 'number';
  if (t.isUnaryExpression(node, { operator: '-' }) && t.isNumericLiteral(node.argument)) return 'number';
  if (t.isIdentifier(node)) return 'unknown';
  if (t.isMemberExpression(node) && arithmetic(node.object) && arithmetic(node.property)) return 'unknown';
  if (t.isUnaryExpression(node, { operator: '+' }) && arithmetic(node.argument)) return 'number';
  if (
    t.isCallExpression(node) &&
    t.isMemberExpression(node.callee, { computed: false }) &&
    t.isIdentifier(node.callee.object, { name: 'Math' }) &&
    t.isIdentifier(node.callee.property, { name: 'floor' }) &&
    node.arguments.length === 1 &&
    arithmetic(node.arguments[0]!)
  )
    return 'unknown';
  if (!t.isBinaryExpression(node) || !['+', '-', '*', '/', '%'].includes(node.operator)) return;
  const left = arithmetic(node.left),
    right = arithmetic(node.right);
  if (!left || !right) return;
  if (node.operator === '+') return left === 'number' && right === 'number' ? 'number' : 'unknown';
  // JS cannot mix number and BigInt operands in these operators. On success
  // a single numeric operand therefore guarantees a numeric result.
  return left === 'number' || right === 'number' ? 'number' : 'unknown';
}

function single(decl: t.Node | null | undefined, kind: 'let' | 'const') {
  if (t.isVariableDeclaration(decl, { kind }) && decl.declarations.length === 1)
    return decl.declarations[0];
}

function loopBody(loop: t.Statement) {
  if (t.isForOfStatement(loop) && !loop.await) {
    const item = single(loop.left, 'const');
    if (!item || !t.isIdentifier(item.id) || !t.isIdentifier(loop.right)) return;
  } else if (t.isForStatement(loop)) {
    const index = single(loop.init, 'let');
    if (!index || !t.isIdentifier(index.id) || !t.isNumericLiteral(index.init, { value: 0 })) return;
    const name = index.id.name;
    if (
      !t.isBinaryExpression(loop.test, { operator: '<' }) ||
      !t.isIdentifier(loop.test.left, { name }) ||
      !arithmetic(loop.test.right) ||
      !t.isUpdateExpression(loop.update, { operator: '++' }) ||
      !t.isIdentifier(loop.update.argument, { name })
    )
      return;
  } else return;
  const body = loop.body;
  return t.isBlockStatement(body) ? (body.body.length === 1 ? body.body[0] : undefined) : body;
}

function method(node: t.Node | null | undefined, name: string, operation: string) {
  if (
    t.isCallExpression(node) &&
    t.isMemberExpression(node.callee, { computed: false }) &&
    t.isIdentifier(node.callee.object, { name }) &&
    t.isIdentifier(node.callee.property, { name: operation })
  )
    return { call: node, receiver: node.callee.object };
}

function addsPair(callback: t.Node | undefined) {
  if (!t.isArrowFunctionExpression(callback) || callback.async || callback.params.length !== 2)
    return false;
  const [a, b] = callback.params;
  return (
    t.isIdentifier(a) &&
    t.isIdentifier(b) &&
    t.isBinaryExpression(callback.body, { operator: '+' }) &&
    t.isIdentifier(callback.body.left, { name: a.name }) &&
    t.isIdentifier(callback.body.right, { name: b.name })
  );
}

/** One private numeric array, one append per iteration, one immediate sum. */
export function memory(unit: Unit, fn: NamedFunction): Patch[] {
  const { body, params, generator, async } = fn.path.node;
  if (
    async ||
    generator ||
    !params.every((p) => t.isIdentifier(p)) ||
    !t.isBlockStatement(body) ||
    body.body.length !== 3
  )
    return [];
  const [declaration, loop, result] = body.body;
  const local = single(declaration, 'const');
  if (
    !local ||
    !t.isIdentifier(local.id) ||
    !t.isArrayExpression(local.init) ||
    local.init.elements.length ||
    !loop ||
    !t.isReturnStatement(result)
  )
    return [];
  const statement = loopBody(loop);
  if (!t.isExpressionStatement(statement)) return [];
  const name = local.id.name;
  const push = method(statement.expression, name, 'push');
  const reduce = method(result.argument, name, 'reduce');
  if (
    !push ||
    !reduce ||
    push.call.arguments.length !== 1 ||
    reduce.call.arguments.length !== 2 ||
    !addsPair(reduce.call.arguments[0]) ||
    !t.isNumericLiteral(reduce.call.arguments[1], { value: 0 })
  )
    return [];
  const value = push.call.arguments[0]!;
  if (arithmetic(value) !== 'number') return [];

  // Both receivers must refer to this declaration. Reject shadowing, reads
  // in the expression or loop bound, captures and every other use.
  const binding = fn.path.scope.getBinding(name);
  if (
    !binding?.constant ||
    binding.path.node !== local ||
    binding.referencePaths.length !== 2 ||
    !binding.referencePaths.every((ref) => ref.node === push.receiver || ref.node === reduce.receiver)
  )
    return [];
  const semicolon = code(unit, declaration!).endsWith(';') ? ';' : '';
  const source = edit(unit, fn, [
    change(declaration!, 'let ' + name + ' = 0' + semicolon),
    change(push.call, name + ' += ' + code(unit, value)),
    change(reduce.call, name),
  ]);
  if (!source) return [];
  return [
    {
      source,
      rule: {
        id: 'stream-sum',
        strategy: 'algorithm',
        title: 'Sum ' + name + ' as the values arrive',
        line: push.call.loc!.start.line,
        reason:
          'Add each number in the original order and avoid storing an array used only for the final sum.',
      },
    },
  ];
}
