import type { Adapter, Binding, ProbeMode } from '../types.js';
import { sameBinding } from '../native.js';

type Language = 'v' | 'odin' | 'd';
type Param = { name: string; type: string; vector: boolean; mutable: boolean };
export type Site = {
  binding: Binding;
  args: Param[];
  result?: string;
  body: number;
  prefix: number;
  mask: string;
};

const types = { d: /^(?:int|long)$/, v: /^(?:int|i64)$/, odin: /^(?:int|i32|i64)$/ };
const headers = {
  d: /^(?:public\s+|private\s+)?(int|long|void)\s+([A-Za-z_]\w*)\s*\(([^()]*)\)\s*\{$/,
  v: /^(?:pub\s+)?fn\s+([a-z]\w*)\s*\(([^()]*)\)\s*(\w+)?\s*\{$/,
  odin: /^([A-Za-z_]\w*)\s*::\s*proc\s*\(([^()]*)\)\s*(?:->\s*(\w+))?\s*\{$/,
};

function parameter(raw: string, lang: Language): Param | undefined {
  const d = lang === 'd',
    v = lang === 'v';
  const parts = d
    ? /^(int|long)\s*(\[\s*\])?\s+([A-Za-z_]\w*)$/.exec(raw)
    : v
      ? /^(mut\s+)?([a-z]\w*)\s+(\[\])?([a-z]\w*)$/.exec(raw)
      : /^([A-Za-z_]\w*)\s*:\s*(\[\s*\])?\s*(\w+)$/.exec(raw);
  if (!parts) return;
  const name = parts[d ? 3 : v ? 2 : 1]!,
    type = parts[d ? 1 : v ? 4 : 3]!,
    vector = !!parts[v ? 3 : 2];
  if (name === '_' || !types[lang].test(type) || (v && parts[1] && !vector)) return;
  return { name, type, vector, mutable: vector && (!v || !!parts[1]) };
}

// Mask literals, line comments and nested block comments without moving any
// offsets. Only select a declaration at file scope, outside conditional code.
function mask(source: string, lang: Language) {
  if (source.length > 2_000_000 || /fav4/i.test(source) || (lang === 'd' && /\b[qrx]["{]/.test(source)))
    return;
  const output: string[] = [];
  let at = 0;
  while (at < source.length) {
    const start = at,
      ch = source[at]!;
    if (source.startsWith('//', at)) {
      at = source.indexOf('\n', at + 2);
      if (at < 0) at = source.length;
    } else if (source.startsWith('/*', at) || (lang === 'd' && source.startsWith('/+', at))) {
      const open = source.slice(at, at + 2),
        close = open[1] + '/';
      const nested = lang !== 'd' || open === '/+';
      let depth = 1;
      at += 2;
      while (at < source.length && depth) {
        if (source.startsWith(close, at)) {
          depth--;
          at += 2;
        } else if (nested && source.startsWith(open, at)) {
          depth++;
          at += 2;
        } else at++;
      }
      if (depth) return;
    } else if (ch === "'" || ch === '"' || ch === '\x60') {
      if (lang === 'v' && source[at - 1] === 'r') return;
      at++;
      while (at < source.length && source[at] !== ch) {
        if (lang === 'v' && source.startsWith('${', at)) return;
        at += ch !== '\x60' && source[at] === '\\' ? 2 : 1;
      }
      if (at >= source.length) return;
      at++;
    } else {
      const match = /[^/'"\x60]+/y;
      match.lastIndex = at;
      output.push(match.exec(source)?.[0] ?? ch);
      at = match.lastIndex || at + 1;
      continue;
    }
    output.push(source.slice(start, at).replace(/[^\n]/g, ' '));
  }
  return output.join('');
}

function inspect(text: string, file: string, lang: Language) {
  const found: Site[] = [];
  if (!file.endsWith('.' + lang)) return found;
  const code = mask(text, lang);
  if (!code) return found;
  const module =
    lang === 'd'
      ? undefined
      : (lang === 'v'
          ? /^\s*module[ \t]+[A-Za-z_]\w*[ \t]*\r?\n/
          : /^\s*package[ \t]+[A-Za-z_]\w*[ \t]*\r?\n/
        ).exec(code);
  if (lang !== 'd' && !module) return found;
  const duplicates = new Set<string>(),
    seen = new Set<string>();
  const stack: string[] = [];
  let offset = 0,
    line = 0,
    previous = '';
  for (const raw of code.split('\n')) {
    const start = offset;
    offset += raw.length + 1;
    line++;
    const open = raw.indexOf('{');
    const head = (open < 0 ? raw : raw.slice(0, open + 1)).trim();
    const candidate =
      lang === 'd'
        ? /^\s*(?!return\b)(?:[A-Za-z_]\w*\s+)+([A-Za-z_]\w*)\s*\(/.exec(head)
        : lang === 'v'
          ? /\bfn\s+([a-z]\w*)\s*[\[(]/.exec(head)
          : /([A-Za-z_]\w*)\s*::\s*proc\b/.exec(head);
    if (candidate) {
      const name = candidate[1]!;
      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
    }
    const match = headers[lang].exec(head);
    if (
      !stack.length &&
      match &&
      !/^[@#]/.test(previous) &&
      (lang !== 'd' || !previous || /[;}]$/.test(previous))
    ) {
      const name = match[lang === 'd' ? 2 : 1]!;
      const rawResult = match[lang === 'd' ? 1 : 3];
      const result = lang === 'd' && rawResult === 'void' ? undefined : rawResult;
      const params = match[lang === 'd' ? 3 : 2]!.split(',').map((s) => parameter(s.trim(), lang));
      if (
        name !== 'main' &&
        name !== '_' &&
        params.length <= 8 &&
        params.every((p) => !!p) &&
        new Set([name, ...params.map((p) => p.name)]).size === params.length + 1 &&
        (!result || types[lang].test(result)) &&
        !(params.filter((p) => p.vector).length > 1 && params.some((p) => p.mutable))
      ) {
        const args = params;
        const binding: Binding = {
          name,
          line,
          parameters: args.map((a) => (a.vector ? 'ints' : 'int')),
          signature:
            name +
            '(' +
            args.map((a) => (a.mutable ? 'mut ' : '') + (a.vector ? '[]' : '') + a.type).join(',') +
            ')->' +
            (result ?? 'void'),
        };
        found.push({
          binding,
          args,
          result,
          body: start + open + 1,
          prefix: module?.[0].length ?? 0,
          mask: code,
        });
      }
    }
    for (const c of raw) {
      if (c === '{') stack.push('}');
      else if (c === '(') stack.push(')');
      else if (c === '[') stack.push(']');
      else if ((c === '}' || c === ']' || c === ')') && stack.pop() !== c) return [];
    }
    if (head) previous = head;
  }
  return stack.length ? [] : found.filter((s) => !duplicates.has(s.binding.name));
}

export function systemAdapter(
  lang: Language,
  probe: (text: string, site: Site, mode: ProbeMode) => string | undefined,
): Adapter {
  return {
    languages: [lang],
    discover(text, file) {
      return inspect(text, file, lang).map((t) => t.binding);
    },
    instrument(text, file, target, mode) {
      const site = inspect(text, file, lang).find((t) => sameBinding(t.binding, target));
      if (site) return probe(text, site, mode);
    },
  };
}
