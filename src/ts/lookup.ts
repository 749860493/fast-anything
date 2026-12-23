import * as t from '@babel/types';
import type { Rewrite } from '../model.js';
import { change, code, type Unit, type NamedFunction } from './syntax.js';
import { localName } from './membership.js';
import { directResult, immediateCallback, localEdit, readonlyArray } from './loop.js';

function field(n: t.Node, id: string) {
  if (
    t.isMemberExpression(n) &&
    !n.computed &&
    t.isIdentifier(n.object, { name: id }) &&
    t.isIdentifier(n.property)
  )
    return n.property.name;
}
function output(n: t.Node, call: t.CallExpression): boolean {
  if (n === call) return true;
  if (t.isOptionalMemberExpression(n) && !n.computed && t.isIdentifier(n.property))
    return n.object === call;
  if (t.isLogicalExpression(n, { operator: '??' }) && t.isLiteral(n.right) && !t.isTemplateLiteral(n.right))
    return output(n.left, call);
  return false;
}
function outputProperty(n: t.Node, call: t.CallExpression): string | undefined {
  if (t.isOptionalMemberExpression(n) && !n.computed && t.isIdentifier(n.property) && n.object === call)
    return n.property.name;
  if (t.isLogicalExpression(n, { operator: '??' }) && t.isLiteral(n.right) && !t.isTemplateLiteral(n.right))
    return outputProperty(n.left, call);
}

// Repeated find and filter calls implement different joins. Only accept one read of a readonly
// parameter from a simple map projection, without writes or arbitrary callbacks.
export function lookupJoin(unit: Unit, fn: NamedFunction) {
  const out: { source: string; rule: Rewrite }[] = [];
  if (['Map', 'Number', 'Array', 'Object', 'Symbol'].some((s) => fn.path.scope.getBinding(s))) return out;
  for (const table of fn.path.node.params) {
    if (!t.isIdentifier(table) || !readonlyArray(table)) continue;
    const ref = fn.path.scope.getBinding(table.name);
    if (!ref?.constant || ref.referencePaths.length !== 1) continue;
    const use = ref.referencePaths[0]!;
    const member = use.parentPath;
    if (
      !member?.isMemberExpression() ||
      member.node.computed ||
      member.node.object !== use.node ||
      !t.isIdentifier(member.node.property) ||
      !['find', 'filter'].includes(member.node.property.name)
    )
      continue;
    const many = member.node.property.name === 'filter';
    const invoke = member.parentPath;
    if (
      !invoke.isCallExpression() ||
      invoke.node.callee !== member.node ||
      invoke.node.arguments.length !== 1
    )
      continue;
    const call = invoke.node;
    const predicate = call.arguments[0];
    if (
      !t.isArrowFunctionExpression(predicate) ||
      predicate.async ||
      predicate.params.length !== 1 ||
      !t.isIdentifier(predicate.params[0])
    )
      continue;
    const eq = predicate.body;
    if (!t.isBinaryExpression(eq, { operator: '===' })) continue;
    const cb = immediateCallback(use, fn);
    if (
      !cb ||
      cb.node.params.length !== 1 ||
      !t.isIdentifier(cb.node.params[0]) ||
      (many ? cb.node.body !== call : !output(cb.node.body, call))
    )
      continue;
    const outer = cb.parentPath.node;
    if (!t.isCallExpression(outer) || outer.arguments.length !== 1 || !directResult(fn, outer)) continue;
    const method = outer.callee;
    if (
      !t.isMemberExpression(method) ||
      !t.isIdentifier(method.property, { name: 'map' }) ||
      !t.isIdentifier(method.object)
    )
      continue;
    const rows = fn.path.scope.getBinding(method.object.name);
    if (!rows?.constant || rows.kind !== 'param' || !readonlyArray(rows.identifier)) continue;
    const inner = predicate.params[0].name,
      project = cb.node.params[0].name;
    if (inner === project || method.object.name === table.name) continue;
    const id = field(eq.left, inner) ?? field(eq.right, inner);
    if (!id) continue;
    const key = field(eq.left, inner) ? eq.right : eq.left;
    if (!t.isIdentifier(key, { name: project }) && !field(key, project)) continue;
    if (predicate.returnType || fn.path.scope.getBinding('undefined')) continue;
    const by = localName(unit, table.name + 'By' + id[0]!.toUpperCase() + id.slice(1));
    const valid = localName(unit, 'canIndex' + table.name[0]!.toUpperCase() + table.name.slice(1));
    const item = localName(unit, 'entry');
    const attr = localName(unit, 'descriptor');
    const list = method.object.name;
    const column = field(key, project);
    const projected = many ? undefined : outputProperty(cb.node.body, call);
    const index = localName(unit, 'position');
    const slot = localName(unit, 'slot');
    const own = localName(unit, 'plainRows');
    const name = table.name;
    const op = many ? 'filter' : 'find';
    const projectedAttr = projected ? localName(unit, 'projectedDescriptor') : undefined;
    const projectedParam = projected ? ', projected?: string' : '';
    const projectedGuard = projected
      ? `\n    if (projected !== undefined && ${slot}.value != null) {\n      const ${projectedAttr} = Object.getOwnPropertyDescriptor(${slot}.value, projected);\n      if (${projectedAttr} ? !('value' in ${projectedAttr}) : projected in Object(${slot}.value)) return false;\n    }`
      : '';
    const check = `const ${own} = (values: readonly unknown[], column?: string${projectedParam}) => {
  if (!Array.isArray(values) || Object.getPrototypeOf(values) !== Array.prototype ||
      ['constructor','map','${op}'].some(key => Object.prototype.hasOwnProperty.call(values, key)) ||
      Object.prototype.hasOwnProperty.call(values, Symbol.iterator)) return false;
  for (let ${index} = 0; ${index} < values.length; ${index}++) {
    const ${slot} = Object.getOwnPropertyDescriptor(values, ${index});
    if (!${slot} || !('value' in ${slot})) return false;
    if (column !== undefined) {
      const ${attr} = ${slot}.value == null ? undefined : Object.getOwnPropertyDescriptor(${slot}.value, column);
      if (!${attr} || !('value' in ${attr})) return false;
    }${projectedGuard}
  }
  return true;
};
const ${valid} = ${own}(${list}${column ? ", '" + column + "'" : ''}) && ${list}.map === Array.prototype.map
  && ${own}(${name}, '${id}'${projected ? ", '" + projected + "'" : ''}) && ${name}.${op} === Array.prototype.${op}
  && ${name}[Symbol.iterator] === Array.prototype[Symbol.iterator];`;
    if (many) {
      // Filtering returns a fresh array on every request. Keep the original
      // element identities and insertion order, including for duplicate keys.
      const group = localName(unit, 'matches');
      const setup = `const ${by} = new Map<unknown, (typeof ${name})[number][]>();
${check}
if (${valid}) {
  for (const ${item} of ${name}) {
    if (Number.isNaN(${item}.${id})) continue;
    const ${group} = ${by}.get(${item}.${id});
    if (${group}) ${group}.push(${item});
    else ${by}.set(${item}.${id}, [${item}]);
  }
}`;
      const lookup = `(${valid} ? (${by}.get(${code(unit, key)})?.slice() ?? []) : ${code(unit, call)})`;
      const source = localEdit(unit, fn, setup, [change(call, lookup)]);
      if (source)
        out.push({
          source,
          rule: {
            id: 'group-join',
            strategy: 'algorithm',
            title: 'Group ' + name + ' by ' + id + ' once',
            line: call.loc!.start.line,
            reason:
              'Index matching rows once per call. Keep order, duplicate matches and independent result arrays. Fall back for custom methods, holes and getters.',
          },
        });
      continue;
    }
    // Map.set alone keeps the last duplicate. Strict equality also differs
    // from Map equality for NaN. Fall back on custom methods, holes and getters.
    const setup = `const ${by} = new Map<unknown, (typeof ${name})[number]>();
${check}
if (${valid}) {
  for (const ${item} of ${name}) {
    if (!Number.isNaN(${item}.${id}) && !${by}.has(${item}.${id})) ${by}.set(${item}.${id}, ${item});
  }
}`;
    const lookup = `(${valid} ? ${by}.get(${code(unit, key)}) : ${code(unit, call)})`;
    const source = localEdit(unit, fn, setup, [change(call, lookup)]);
    if (source)
      out.push({
        source,
        rule: {
          id: 'lookup-join',
          strategy: 'algorithm',
          title: 'Index ' + name + ' by ' + id,
          line: call.loc!.start.line,
          reason:
            'Look up each key once in a first-match index. Preserve duplicate order and strict equality, with a fallback for custom accessors.',
        },
      });
  }
  return out;
}
