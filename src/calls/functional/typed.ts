import type { Adapter, Binding, ProbeMode, Shape } from '../types.js';
import { lex } from '../managed/lex.js';

export type TypedSite = {
  binding: Binding;
  params: { name: string; type: string }[];
  result: string;
  start: number;
  open: number;
  end: number;
};
const shapes: Record<string, Shape> = {
  Int: 'int',
  Bool: 'bool',
  String: 'string',
  'Array<Int>': 'ints',
  'Array<String>': 'strings',
  'List(Int)': 'ints',
};
const id = /^[a-z][A-Za-z0-9_]*$/;

function parse(text: string, haxe: boolean) {
  if (/faCallsV4|FaCallsV4|fa_calls_v4/.test(text)) return [];
  if (
    haxe
      ? /#|~\/|\$\{|@:\s*(?:macro|build|generic|overload)\b/.test(text)
      : /@target\b|\b(?:Append|Global|Trim|Undefined|Nanosecond)\b/.test(text)
  )
    return [];
  // Only the shared brace/parenthesis and comment syntax is accepted.
  // Exclude Haxe interpolation and regular expressions before tokenizing.
  const tokens = lex(text, 'java');
  if (!tokens) return [];
  if (
    /\b(?:class|abstract|typedef|enum|type|alias|as)\s+(?:Int|Bool|String|Array|List|Void|Sys|Std|Math)\b/.test(
      text,
    )
  )
    return [];
  const word = (i: number) => tokens[i]?.word ?? '';
  const compact = (a: number, b: number) =>
    tokens
      .slice(a, b)
      .map((t) => t.word)
      .join('');
  const allowed = haxe
    ? ['Int', 'String', 'Bool', 'Array<Int>', 'Array<String>']
    : ['Int', 'List(Int)', 'Bool'];
  const names = new Map<string, number>(),
    owners = new Map<number, string>(),
    sites: TypedSite[] = [];
  for (const [i, t] of tokens.entries()) {
    if (haxe && t.parent === -1 && t.word === 'class' && word(i + 2) === '{')
      owners.set(i + 2, word(i + 1));
    if (t.word !== (haxe ? 'function' : 'fn')) continue;
    const name = word(i + 1);
    names.set(name, (names.get(name) ?? 0) + 1);
    const start = haxe ? i - 2 : i - 1;
    if (name === 'main' || !id.test(name) || word(i + 2) !== '(' || start < 0) continue;
    if (haxe) {
      if (
        !owners.has(t.parent) ||
        !['publicstatic', 'staticpublic'].includes(compact(start, i)) ||
        !['{', '}', ';'].includes(word(start - 1))
      )
        continue;
    } else if (
      t.parent !== -1 ||
      word(start) !== 'pub' ||
      word(start - 1) === ')' ||
      !/^[_a-z][a-z0-9_]*$/.test(name)
    )
      continue;
    const close = tokens[i + 2]!.pair;
    if (close - i > 256 || (haxe ? word(close + 1) !== ':' : compact(close + 1, close + 3) !== '->'))
      continue;
    const returns = close + (haxe ? 2 : 3);
    let open = returns;
    while (open < returns + 6 && word(open) && word(open) !== '{') open++;
    const result = compact(returns, open);
    if (word(open) !== '{' || (!allowed.includes(result) && !(haxe && result === 'Void'))) continue;
    const params: TypedSite['params'] = [];
    let position = i + 3;
    while (position < close) {
      const arg = word(position);
      if (!id.test(arg) || arg === name || word(position + 1) !== ':' || params.some((p) => p.name === arg))
        break;
      let end = position + 2;
      while (end < close && word(end) !== ',') end++;
      const type = compact(position + 2, end);
      if (!allowed.includes(type)) break;
      params.push({ name: arg, type });
      position = end === close ? end : end + 1;
    }
    if (position !== close || params.length > 20 || (!haxe && !params.some((p) => p.type !== 'Bool')))
      continue;
    const binding = {
      name,
      line: tokens[start]!.line,
      parameters: params.map((p) => shapes[p.type]!),
      signature: (owners.get(t.parent) ?? '') + '.' + compact(start, open),
    };
    sites.push({
      binding,
      params,
      result,
      start: tokens[start]!.start,
      open: tokens[open]!.end,
      end: tokens[tokens[open]!.pair]!.end,
    });
  }
  return sites.filter((t) => names.get(t.binding.name) === 1);
}

export function typed(
  language: 'haxe' | 'gleam',
  emit: (text: string, site: TypedSite, mode: ProbeMode) => string,
): Adapter {
  const haxe = language === 'haxe';
  const inspect = (text: string, file: string) =>
    file.endsWith(haxe ? '.hx' : '.gleam') ? parse(text, haxe) : [];
  return {
    languages: [language],
    discover(text, file) {
      return inspect(text, file).map((t) => t.binding);
    },
    instrument(text, file, target, mode) {
      const selected = inspect(text, file).find(
        ({ binding: b }) =>
          b.name === target.name &&
          b.line === target.line &&
          b.signature === target.signature &&
          b.parameters.join() === target.parameters.join() &&
          !target.parameterLengths,
      );
      return selected && emit(text, selected, mode);
    },
  };
}
