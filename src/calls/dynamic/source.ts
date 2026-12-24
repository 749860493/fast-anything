import type { Site } from '../scripting/source.js';

export type Token = { value: string; line: number; end: number; depth: number };

// Keep only token boundaries and the depth of each declaration. Literal
// contents never participate in name resolution or parameter discovery.
export function tokens(text: string, language: 'lua' | 'perl'): Token[] {
  const lua = language === 'lua';
  const word = lua ? /[a-z_]\w*|==|~=|./iy : /[$@%]\w+|\$#\w+|[a-z_]\w*|::|=>|->|./iy;
  const bracket = /\[(=*)\[/y;
  const list: Token[] = [];
  const stack: string[] = [];
  let i = 0,
    line = 1;
  while (i < text.length) {
    if (list.length > 250000) return [];
    const start = i,
      ch = text[i]!;
    if (/\s/.test(ch)) {
      if (ch === '\n') line++;
      i++;
      continue;
    }
    const comment = lua ? text.startsWith('--', i) : ch === '#';
    if (comment) i += lua ? 2 : 1;
    bracket.lastIndex = i;
    const long = lua && bracket.exec(text);
    let value: string;
    if (long) {
      const delim = ']' + long[1] + ']';
      const end = text.indexOf(delim, bracket.lastIndex);
      if (end < 0) return [];
      i = end + delim.length;
      value = '<literal>';
    } else if (comment) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    } else if (ch === '"' || ch === "'") {
      i++;
      while (i < text.length && text[i] !== ch) i += text[i] === '\\' ? 2 : 1;
      if (i >= text.length) return [];
      i++;
      value = '<literal>';
    } else {
      if (
        !lua &&
        (ch === '/' ||
          ch === '\x60' ||
          text.startsWith('<<', i) ||
          (ch === '=' && (i === 0 || text[i - 1] === '\n') && /[a-z]/i.test(text[i + 1] ?? '')))
      )
        return [];
      word.lastIndex = i;
      const match = word.exec(text);
      if (!match) return [];
      i = word.lastIndex;
      value = match[0];
      if (!lua && value === 'qw') {
        const words = /\s*(?:\([\w,:\s]*\)|\{[\w,:\s]*\})/y;
        words.lastIndex = i;
        if (!words.exec(text)) return [];
        i = words.lastIndex;
        value = '<literal>';
      }
      if (!lua && /^(?:q|qq|qw|qx|qr|m|s|tr|y|format|__END__|__DATA__)$/.test(value)) return [];
    }
    const depth = stack.length;
    if (value === '(') stack.push(')');
    else if (value === '{') stack.push('}');
    else if (value === '[') stack.push(']');
    else if (lua && ['function', 'if', 'do'].includes(value)) stack.push('end');
    else if (lua && value === 'repeat') stack.push('until');
    else if ([')', ']', '}'].includes(value) || (lua && ['end', 'until'].includes(value))) {
      if (stack.pop() !== value) return [];
    }
    if (!comment) list.push({ value, line, end: i, depth });
    for (let n = start; n < i; n++) if (text[n] === '\n') line++;
  }
  return stack.length ? [] : list;
}

// Recognize a comma-separated list of bare names or Perl scalar variables.
export function params(ts: Token[], open: number, perl = false) {
  if (ts[open]?.value !== '(') return;
  const names: string[] = [];
  let pos = open + 1;
  const valid = perl ? /^\$[a-z_]\w*$/i : /^[a-z_]\w*$/i;
  if (ts[pos]?.value !== ')')
    for (;;) {
      const value = ts[pos++]?.value;
      if (!value || !valid.test(value) || names.includes(value) || names.length === 32) return;
      names.push(value);
      if (ts[pos]?.value !== ',') break;
      pos++;
    }
  if (ts[pos]?.value === ')') return { names, close: pos };
}

export function declarations<T extends Site>(
  ts: Token[],
  keyword: 'function' | 'sub',
  parse: (i: number, name: string) => T | undefined,
) {
  const names = new Set<string>(),
    ambiguous = new Set<string>();
  const sites: T[] = [];
  for (const [i, t] of ts.entries()) {
    if (t.value !== keyword) continue;
    const name = ts[i + 1]?.value;
    if (!name || !/^[a-z_]\w*$/i.test(name)) continue;
    if (names.has(name)) ambiguous.add(name);
    names.add(name);
    if (!t.depth) {
      const site = parse(i, name);
      if (site) sites.push(site);
    }
  }
  return sites.filter((s) => !ambiguous.has(s.binding.name));
}
