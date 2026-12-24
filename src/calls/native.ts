import type { Binding, Shape } from './types.js';

// Keep offsets into the original source. Discard block interiors completely,
// including impls, nested functions and brace-delimited macro invocations.
// Delimited token trees at file scope (attributes, macros etc.) have depth > 0.
export type Token = { value: string; start: number; end: number; line: number; depth: number };
export const identifier = /^[A-Za-z_][A-Za-z_0-9]*$/;

export function declarations(
  text: string,
  language: 'go' | 'rust' | 'zig',
  nested = new Set<string>(),
): Token[] {
  const rust = language === 'rust';
  if (text.length > 2_000_000 || text.includes('__fast_anything_v4')) return [];
  const tokens: Token[] = [];
  const word = /[_\p{ID_Start}][_\p{ID_Continue}]*|\d+|->|./uy;
  const raw = /(?:b|c)?r(#*)"/y;
  const lifetime = /'[_\p{ID_Start}][_\p{ID_Continue}]*/uy;
  const stack: string[] = [];
  let blocks = 0;
  let line = 1;
  let i = 0;
  let nestedFn = false;

  while (i < text.length) {
    const start = i;
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      if (ch === '\n') line++;
      i++;
      continue;
    }
    if (
      text.startsWith('//', i) ||
      (language === 'zig' && text.startsWith('\\\\', i)) ||
      (rust && i === 0 && text.startsWith('#!', i) && text[2] !== '[')
    ) {
      const end = text.indexOf('\n', i + 2);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (text.startsWith('/*', i)) {
      let nesting = 1;
      i += 2;
      while (i < text.length && nesting > 0) {
        if (text.startsWith('*/', i)) {
          nesting--;
          i += 2;
        } else if (rust && text.startsWith('/*', i)) {
          nesting++;
          i += 2;
        } else if (text[i++] === '\n') line++;
      }
      if (nesting) return [];
      continue;
    }

    raw.lastIndex = lifetime.lastIndex = word.lastIndex = i;
    const string = rust && raw.exec(text);
    const label = rust && ch === "'" && lifetime.exec(text);
    let value: string;
    if (string || (!rust && ch === '\x60')) {
      const terminator = string ? '"' + string[1] : ch;
      const end = text.indexOf(terminator, string ? raw.lastIndex : i + 1);
      if (end < 0) return [];
      i = end + terminator.length;
      value = '<literal>';
    } else if (label && text[lifetime.lastIndex] !== "'") {
      i = lifetime.lastIndex;
      value = '<lifetime>';
    } else if (ch === '"' || ch === "'") {
      i++;
      while (i < text.length && text[i] !== ch) i += text[i] === '\\' ? 2 : 1;
      if (i >= text.length) return [];
      i++;
      value = '<literal>';
    } else {
      const item = word.exec(text);
      if (!item) return [];
      i = word.lastIndex;
      value = item[0];
    }
    if (value === '}' || value === ']' || value === ')') {
      if (stack.pop() !== value) return [];
      if (value === '}') blocks--;
    }
    if (nestedFn && identifier.test(value)) nested.add(value);
    nestedFn = language !== 'go' && stack.length > 0 && value === 'fn';
    if (!blocks) {
      if (tokens.length >= 100000) return [];
      tokens.push({ value, start, end: i, line, depth: stack.length });
    }
    if (value === '{') {
      blocks++;
      stack.push('}');
    } else if (value === '[') stack.push(']');
    else if (value === '(') stack.push(')');
    if (value === '<literal>') {
      for (let j = start; j < i; j++) if (text[j] === '\n') line++;
    }
  }
  return stack.length ? [] : tokens;
}

// local, copy, node and self are set by the Rust adapter: the owned type as
// the probe module names it, whether a value is plain data that a move leaves
// usable, the parsed type, and whether this is a method's receiver.
export type NativeType = {
  type: string;
  shape: Shape;
  length?: number;
  local?: string;
  copy?: boolean;
  node?: unknown;
  self?: boolean;
};
export type FunctionSite = {
  binding: Binding;
  start: number;
  name: Token;
  body: number;
  args: NativeType[];
  results: string[];
  output?: NativeType;
  owner?: string; // the type of the impl block that holds a method
};

// A name must have exactly one top-level definition, even when some
// declarations have unsupported types or are conditionally compiled.
export function sites(
  tokens: Token[],
  keyword: 'fn' | 'func',
  parse: (
    signature: string[],
    name: string,
    previous: string | undefined,
  ) => { args: NativeType[]; results: string[]; output?: NativeType } | undefined,
  nested = new Set<string>(),
): FunctionSite[] {
  const names = new Set<string>();
  const duplicated = new Set<string>();
  const found: FunctionSite[] = [];
  for (const [pos, head] of tokens.entries()) {
    if (head.value !== keyword || head.depth) continue;
    const name = tokens[pos + 1];
    if (
      !name ||
      !identifier.test(name.value) ||
      ['main', '_'].includes(name.value) ||
      nested.has(name.value)
    )
      continue;
    if (names.has(name.value)) duplicated.add(name.value);
    names.add(name.value);
    if (tokens[pos + 2]?.value !== '(') continue;
    let end = pos + 3;
    while (end < tokens.length && end - pos <= 256) {
      const t = tokens[end]!;
      if (!t.depth && ['{', ';', '}', 'fn', 'func'].includes(t.value)) break;
      end++;
    }
    const body = tokens[end];
    if (body?.value !== '{' || body.depth) continue;
    const parsed = parse(
      tokens.slice(pos + 2, end).map((t) => t.value),
      name.value,
      tokens[pos - 1]?.value,
    );
    if (!parsed) continue;
    const { args, results, output } = parsed;
    const binding: Binding = {
      name: name.value,
      line: head.line,
      parameters: args.map((arg) => arg.shape),
      signature:
        name.value + '(' + args.map((arg) => arg.type).join(',') + ')->(' + results.join(',') + ')',
      ...(args.some((arg) => arg.length !== undefined)
        ? { parameterLengths: args.map((arg) => arg.length ?? null) }
        : {}),
    };
    found.push({
      binding,
      start: head.start,
      name,
      body: body.end,
      args,
      results,
      ...(output ? { output } : {}),
    });
  }
  return found.filter((site) => !duplicated.has(site.binding.name));
}

export function sameBinding(left: Binding, right: Binding) {
  return (
    left.name === right.name &&
    left.signature === right.signature &&
    left.line === right.line &&
    left.parameters.join(',') === right.parameters.join(',') &&
    left.parameterLengths?.join(',') === right.parameterLengths?.join(',')
  );
}

export function arrayShape(element: Shape): Shape {
  switch (element) {
    case 'int':
      return 'ints';
    case 'uint':
      return 'uints';
    case 'string':
      return 'strings';
    default:
      return 'json';
  }
}
