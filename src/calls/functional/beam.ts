import type { Adapter, Binding, ProbeMode, Shape } from '../types.js';

export type Beam = { binding: Binding; params: string[]; start: number; end: number };
type Kind = 'erlang' | 'elixir';
const guardTypes: Record<string, Shape> = {
  is_integer: 'int',
  is_boolean: 'bool',
  is_binary: 'string',
  is_list: 'ints',
};

// Keep declaration offsets stable through comments, strings and heredocs.
// Unsupported sigils, character literals and compile-time branching are skipped.
function mask(source: string, ex: boolean) {
  if (source.length > 2 * 1024 * 1024 || /fa_calls_v4|FaCallsV4/.test(source)) return;
  let i = 0,
    result = '';
  while (i < source.length) {
    const ch = source[i]!,
      start = i;
    if (ch === (ex ? '#' : '%')) {
      while (i < source.length && !/[\n\r]/.test(source[i]!)) i++;
      result += ' '.repeat(i - start);
    } else if (ch === '"' || ch === "'") {
      const end = source.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += end.length;
      while (i < source.length && !source.startsWith(end, i)) {
        if (ex && source.startsWith('#{', i)) {
          const close = source.indexOf('}', i + 2);
          if (close < 0 || /[{}'"]/.test(source.slice(i + 2, close))) return;
          i = close + 1;
        } else i += source[i] === '\\' ? 2 : 1;
      }
      if (i >= source.length) return;
      i += end.length;
      result += '~' + source.slice(start + 1, i).replace(/[^\n\r]/g, ' ');
    } else {
      if ((ex && ch === '~' && /[a-zA-Z]/.test(source[i + 1] ?? '')) || (!ex && ch === '$')) return;
      result += ch;
      i++;
    }
  }
  return result;
}

function site(
  kind: Kind,
  owner: string,
  name: string,
  args: string,
  guard: string,
  start: number,
  end: number,
  line: number,
): Beam | undefined {
  const ex = kind === 'elixir';
  const params = args.trim() ? args.split(',').map((p) => p.trim()) : [];
  if (
    params.length > 20 ||
    new Set(params).size !== params.length ||
    params.includes(name) ||
    name === 'main'
  )
    return;
  if (params.some((p) => !(ex ? /^[a-z][A-Za-z0-9_]*$/ : /^[A-Z][A-Za-z0-9_]*$/).test(p))) return;
  const parameters: Shape[] = params.map(() => 'json');
  if (guard.trim()) {
    const tests = guard
      .trim()
      .replace(/^when\s+/, '')
      .split(ex ? /\s+and\s+/ : /,/);
    for (const test of tests) {
      const m = /^(is_integer|is_list|is_binary|is_boolean)\s*\(\s*(\w+)\s*\)$/.exec(test.trim());
      if (!m || !params.includes(m[2]!)) return;
      parameters[params.indexOf(m[2]!)] = guardTypes[m[1]!]!;
    }
  }
  const signature = owner + '.' + name + '(' + params.join(',') + ')' + guard.replace(/\s+/g, '');
  return { binding: { name, line, parameters, signature }, params, start, end };
}

function erlang(text: string) {
  if (/^\s*-(?:if|else|endif|define|include|compile|on_load)\b/m.test(text)) return [];
  const exports = new Set<string>(),
    names = new Map<string, number>(),
    sites: Beam[] = [];
  let offset = 0,
    owner = '',
    line = 1;
  for (const dot of text.matchAll(/\.(?=\s|$)/g)) {
    const raw = text.slice(offset, dot.index);
    const body = raw.trimStart(),
      space = raw.length - body.length;
    const start = offset + space,
      first = line + (raw.slice(0, space).match(/\n/g)?.length ?? 0);
    offset = dot.index + 1;
    line += raw.match(/\n/g)?.length ?? 0;
    const module = /^-module\s*\(\s*([a-z]\w*)\s*\)\s*$/.exec(body);
    if (module) {
      if (owner) return [];
      owner = module[1]!;
      continue;
    }
    const exported = /^-export\s*\(\s*\[([^\]]*)\]\s*\)\s*$/.exec(body);
    if (exported) {
      for (const entry of exported[1]!.split(',')) exports.add(entry.replace(/\s+/g, ''));
      continue;
    }
    if (body.startsWith('-')) continue;
    const name = /^([a-z]\w*)\s*\(/.exec(body)?.[1];
    if (!name) return [];
    names.set(name, (names.get(name) ?? 0) + 1);
    // A replacement may never split a group of clauses.
    if (!owner || new RegExp(';\\s*(?:' + name + '|~)\\s*\\(').test(body)) continue;
    const head = /^[a-z]\w*\s*\(([^()]*)\)\s*(when\b[^;]*?)?->/.exec(body);
    if (!head) continue;
    const found = site('erlang', owner, name, head[1]!, head[2] ?? '', start, start + name.length, first);
    if (found) sites.push(found);
  }
  if (text.slice(offset).trim()) return [];
  return sites.filter(
    (t) => names.get(t.binding.name) === 1 && exports.has(t.binding.name + '/' + t.params.length),
  );
}

function elixir(text: string) {
  if (
    /\b(?:quote|unquote|defdelegate|defmacro|defmacrop|defimpl|defprotocol|super)\b|;\s*def(?:p|module)?\b/.test(
      text,
    )
  )
    return [];
  const names = new Map<string, number>(),
    sites: Beam[] = [];
  let depth = 0,
    owner = '',
    offset = 0,
    inModule = false;
  const lines = text.split('\n');
  for (const [index, raw] of lines.entries()) {
    const line = raw.trimStart(),
      start = offset + raw.length - line.length;
    offset += raw.length + 1;
    const module = /^defmodule\s+([A-Z][A-Za-z0-9_.]*)\s+do\s*$/.exec(line);
    if (module) {
      if (owner || depth) return [];
      owner = module[1]!;
      inModule = true;
    }
    const declaration = /^(defp?)\s+([a-z]\w*[?!]?)/.exec(line);
    if (declaration) {
      const name = declaration[2]!;
      names.set(name, (names.get(name) ?? 0) + 1);
      const head = /^def\s+[a-z]\w*[?!]?\s*\(([^()]*)\)\s*(when\b.*?)?(?:,\s*do:|\bdo\s*$)/.exec(line);
      if (inModule && depth === 1 && head) {
        const found = site(
          'elixir',
          owner,
          name,
          head[1]!,
          head[2] ?? '',
          start,
          start + declaration[0].length,
          index + 1,
        );
        if (found) sites.push(found);
      }
    }
    for (const token of line.matchAll(/(?<![.:\w])(?:do|fn|end)\b(?!:)/g)) {
      depth += token[0] === 'end' ? -1 : 1;
      if (depth < 0) return [];
      if (!depth) inModule = false;
    }
  }
  if (depth) return [];
  return sites.filter((t) => names.get(t.binding.name) === 1);
}

export function beam(kind: Kind, emit: (site: Beam, mode: ProbeMode) => string): Adapter {
  const ex = kind === 'elixir';
  function inspect(text: string, file: string) {
    if (!(ex ? /\.exs?$/i : /\.erl$/i).test(file)) return [];
    const source = mask(text, ex);
    return source ? (ex ? elixir(source) : erlang(source)) : [];
  }
  return {
    languages: [kind],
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
      if (!selected) return;
      return text.slice(0, selected.start) + emit(selected, mode) + text.slice(selected.end);
    },
  };
}
