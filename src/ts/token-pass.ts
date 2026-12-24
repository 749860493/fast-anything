import { existsSync } from 'node:fs';
import { parseTsconfig } from 'get-tsconfig';
import { safe } from '../workspace.js';
import type { NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import type { Rewrite } from '../model.js';
import { indent } from './membership.js';
import { change, code, edit, typedFile, type NamedFunction, type Unit } from './syntax.js';

function call(node: t.Node | undefined, name: string) {
  if (t.isTSNonNullExpression(node)) node = node.expression;
  if (
    t.isCallExpression(node) &&
    !node.typeArguments &&
    node.arguments.length === 1 &&
    t.isMemberExpression(node.callee) &&
    !node.callee.computed &&
    t.isIdentifier(node.callee.property, { name })
  )
    return { receiver: node.callee.object, arg: node.arguments[0], node };
}

// The mapper can do arbitrary work inside its branch. Otherwise its only
// actions must be reading token[0], comparing characters and returning token.
function exceptions(callback: t.Node | undefined) {
  if (
    !t.isArrowFunctionExpression(callback) ||
    callback.async ||
    callback.params.length !== 1 ||
    !t.isIdentifier(callback.params[0]) ||
    !t.isBlockStatement(callback.body) ||
    callback.body.body.length !== 3
  )
    return;
  const [decl, branch, result] = callback.body.body;
  if (!t.isVariableDeclaration(decl, { kind: 'const' }) || decl.declarations.length !== 1) return;
  const { id, init } = decl.declarations[0]!;
  const name = callback.params[0].name;
  if (
    !t.isIdentifier(id) ||
    !t.isMemberExpression(init) ||
    !init.computed ||
    !t.isIdentifier(init.object, { name }) ||
    !t.isNumericLiteral(init.property, { value: 0 }) ||
    !t.isIfStatement(branch) ||
    branch.alternate ||
    !t.isReturnStatement(result) ||
    !t.isIdentifier(result.argument, { name })
  )
    return;
  const chars = new Set<string>();
  const collect = (test: t.Node): boolean => {
    if (t.isLogicalExpression(test, { operator: '||' })) return collect(test.left) && collect(test.right);
    if (
      !t.isBinaryExpression(test, { operator: '===' }) ||
      !t.isIdentifier(test.left, { name: id.name }) ||
      !t.isStringLiteral(test.right) ||
      test.right.value.length !== 1
    )
      return false;
    chars.add(test.right.value);
    return chars.size <= 4;
  };
  if (collect(branch.test)) return chars;
}

// With plain /g, a final top-level dot covers every non-line-terminator.
// The earlier alternatives must consume at least one code unit, otherwise
// match() can advance past unconsumed text after a zero-width match.
function covers(pattern: string) {
  let depth = 0,
    inClass = false,
    start = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '\\') i++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '|' && !depth) {
      if (!/^[a-zA-Z0-9_'":#%!-](?![*?{])/.test(pattern.slice(start, i))) return false;
      start = i + 1;
    }
  }
  return pattern.slice(start) === '.';
}

function literal(path: NodePath, arg: t.Node | undefined) {
  if (t.isRegExpLiteral(arg)) return { literal: arg };
  if (!t.isIdentifier(arg)) return;
  const binding = path.scope.getBinding(arg.name);
  if (
    !binding?.constant ||
    binding.kind !== 'const' ||
    binding.referencePaths.length !== 1 ||
    !binding.path.isVariableDeclarator() ||
    !t.isIdentifier(binding.path.node.id) ||
    !t.isRegExpLiteral(binding.path.node.init)
  )
    return;
  const block = binding.path.parentPath.parentPath;
  if (!block?.isProgram() && !block?.isBlockStatement()) return;
  return { literal: binding.path.node.init, binding };
}

// Guarding a shared expression needs ES2015 Reflect, Object.is and RegExp.flags.
// Follow the closest project config, including extends, without walking above
// the measured snapshot. Inline literals do not need those APIs.
function supportsSharedRegexps(root: string, file: string) {
  const segments = file.split('/');
  segments.pop();
  try {
    for (;;) {
      const config = safe(root, [...segments, 'tsconfig.json'].join('/'));
      if (existsSync(config)) {
        const opts = parseTsconfig(config).compilerOptions;
        if (opts?.noLib || /^(?:es3|es5)$/i.test(opts?.target ?? '')) return false;
        if (opts?.lib) return opts.lib.some((name) => /^es(?:6|20(?:1[5-9]|[2-9]\d)|next)$/i.test(name));
        return true;
      }
      if (!segments.length) return true;
      segments.pop();
    }
  } catch {
    return false;
  }
}

export function tokenPass(unit: Unit, fn: NamedFunction, root?: string) {
  const out: { source: string; rule: Rewrite }[] = [];
  if (!unit.text.includes('.match') || !unit.text.includes('.join')) return out;
  const typed = typedFile.test(unit.file);
  fn.path.traverse({
    Function(p) {
      p.skip();
    },
    CallExpression(p) {
      const next = call(p.node, 'match');
      const join = call(next?.receiver, 'join');
      if (!next || !join || !t.isStringLiteral(join.arg, { value: '' })) return;
      const map = call(join.receiver, 'map');
      const match = call(map?.receiver, 'match');
      if (!match || !t.isIdentifier(match.receiver)) return;
      const input = p.scope.getBinding(match.receiver.name);
      if (!input?.constant || input.kind !== 'param' || input.scope !== fn.path.scope) return;
      const type = input.identifier.typeAnnotation;
      if (typed && !(t.isTSTypeAnnotation(type) && t.isTSStringKeyword(type.typeAnnotation))) return;
      const chars = exceptions(map?.arg);
      const first = literal(p, match.arg),
        second = literal(p, next.arg);
      if (!chars || !first || !second || first.literal.flags !== 'g' || !covers(first.literal.pattern))
        return;
      // The next match must overwrite legacy RegExp statics, even for one
      // character. A terminal unescaped "|." in a valid pattern is top-level.
      const following = second.literal.pattern;
      if (
        second.literal.flags !== 'g' ||
        !(following === '.' || (following.endsWith('|.') && !following.endsWith('\\|.')))
      )
        return;
      if (root && (first.binding || second.binding) && !supportsSharedRegexps(root, unit.file)) return;
      // Avoid reading the second binding before its initialization.
      if (
        second.binding &&
        (first.binding?.scope !== second.binding.scope || second.literal.start! >= first.literal.start!)
      )
        return;
      if (
        p.findParent(
          (a) => a.isWithStatement() || (a.isExpressionStatement() && a.node.start === join.node.start),
        )
      )
        return;
      // Reject shadowing, aliases and direct changes to the guard's built-ins.
      const sensitive = new Set([
        'eval',
        'prototype',
        '__proto__',
        'getPrototypeOf',
        'Object',
        'Reflect',
        'RegExp',
      ]);
      if (
        t.traverseFast(fn.path.scope.getProgramParent().path.node, (n) => {
          if (
            (t.isIdentifier(n) && sensitive.has(n.name)) ||
            (t.isStringLiteral(n) && sensitive.has(n.value))
          )
            return t.traverseFast.stop;
        })
      )
        return;

      const text = code(unit, match.receiver);
      const checks = ['typeof ' + text + " === 'string'", text + '.trim().length > 0'];
      // A custom receiver in an earlier call could have retained and changed
      // either RegExp. Check descriptors before reading any mutable properties.
      for (const re of [first, second]) {
        if (!re.binding) continue;
        const name = re.binding.identifier.name;
        checks.push(
          'Object.getPrototypeOf(' + name + ') === RegExp.prototype',
          'Reflect.ownKeys(' + name + ').length === 1',
          'Object.getOwnPropertyDescriptor(' + name + ", 'lastIndex')?.writable",
          'Object.is(' + name + '.lastIndex, 0)',
          name + '.source === ' + JSON.stringify(re.literal.pattern),
          name + ".flags === 'g'",
        );
      }
      // Only test nonblank strings. This way even a successful test on the
      // fallback path is followed by a successful match in the original code.
      const special = Array.from(chars, (c) =>
        /^[a-zA-Z0-9]$/.test(c) ? c : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
      ).join('');
      checks.push('!/[' + special + '\\r\\n\\u2028\\u2029]/.test(' + text + ')');
      const nl = unit.text.includes('\r\n') ? '\r\n' : '\n';
      const pad = indent(unit, join.node.start!);
      const line = nl + pad + (pad.includes('\t') ? '\t' : '  ');
      const guard = checks.join(' &&' + line);
      const patch = change(
        join.node,
        '(' + guard + line + '? ' + text + line + ': ' + code(unit, join.node) + ')',
      );
      const source = edit(unit, fn, [patch]);
      if (source)
        out.push({
          source,
          rule: {
            id: 'token-pass',
            strategy: 'algorithm',
            title: 'Skip identity token mapping in ' + text,
            line: join.node.loc!.start.line,
            reason:
              'Skip matching, mapping and rejoining when every token stays unchanged. Keep the original pass for special characters and custom inputs.',
          },
        });
    },
  });
  return out;
}
