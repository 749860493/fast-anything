import type { Adapter, Binding } from './types.js';
import { sameBinding } from './native.js';
import { fortranProbe } from './scientific/fortran.js';

export type Integer = 'integer' | 'integer(4)' | 'integer(8)';
export type Parameter = { name: string; type: Integer; intent: '' | 'in' | 'inout'; size?: number | ':' };
export type Procedure = {
  binding: Binding;
  args: Parameter[];
  result?: Integer;
  first: number;
  last: number;
  header: string;
  external: boolean;
};

function integer(raw: string): Integer | undefined {
  const clean = raw.replace(/\s+/g, '').replace('kind=', '');
  if (clean === 'integer' || clean === 'integer(4)' || clean === 'integer(8)') return clean;
}

// Keep one free-form statement per physical line. Quoted exclamation marks
// and doubled quotes are data. Continuations and preprocessing are ambiguous.
function line(raw: string) {
  let quote = '',
    code = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote) {
      if (c === quote && raw[i + 1] === quote) i++;
      else if (c === quote) quote = '';
    } else if (c === '!') break;
    else if (c === "'" || c === '"') {
      quote = c;
      code += '?';
    } else if (c === ';' || c === '#') return;
    else code += c;
  }
  if (!quote && !code.trimEnd().endsWith('&')) return code.trim().toLowerCase();
}

function declarations(lines: string[]) {
  const found = new Map<string, Parameter>();
  for (const statement of lines) {
    if (!/^integer\b/.test(statement)) continue;
    const match = /^(integer(?:\s*\([^)]*\))?)\s*(.*?)\s*::\s*(.+)$/.exec(statement);
    if (!match) continue;
    const type = integer(match[1]!);
    if (!type) continue;
    const attributes = match[2]!.replace(/\s/g, '');
    if (attributes && !/^(?:,(?:intent\(in(?:out)?\)|dimension\(:\)))+$/.test(attributes)) continue;
    const intent = attributes.includes('intent(inout)')
      ? 'inout'
      : attributes.includes('intent(in)')
        ? 'in'
        : '';
    for (const entry of match[3]!.split(',')) {
      const item = /^([a-z]\w*)(?:\((:|\d{1,5})\))?$/.exec(entry.replace(/\s/g, ''));
      if (!item) continue;
      const name = item[1]!;
      const extent = item[2] ?? (attributes.includes('dimension(:)') ? ':' : undefined);
      if (found.has(name)) return;
      if (extent !== ':' && Number(extent) > 16384) return;
      const size = extent === ':' || extent === undefined ? extent : Number(extent);
      found.set(name, { name, type, intent, size });
    }
  }
  return found;
}

function inspect(text: string, file: string): Procedure[] {
  if (!/\.f(?:90|95|03|08)$/i.test(file) || text.length > 2_000_000 || /fav4/i.test(text)) return [];
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const code = line(raw);
    if (code === undefined || /^(?:(?:abstract\s+)?interface\b|include\b|entry\b)/.test(code)) return [];
    lines.push(code);
  }
  let host = false,
    contained = false;
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  const sites: Procedure[] = [];
  for (const [first, header] of lines.entries()) {
    if (/^(?:program|module)\s+[a-z]\w*$/.test(header)) {
      host = true;
      contained = false;
    }
    if (/^end\s*(?:program|module)\b/.test(header)) {
      host = false;
      contained = false;
    }
    if (header === 'contains' && host) contained = true;
    const fn = /\b(function|subroutine)\s+([a-z]\w*)\s*\(/.exec(header);
    if (!fn) continue;
    const name = fn[2]!;
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
    const start =
      /^(?:(integer(?:\s*\([^)]*\))?)\s+)?(function|subroutine)\s+([a-z]\w*)\s*\(([^()]*)\)\s*(?:result\s*\(\s*([a-z]\w*)\s*\))?$/.exec(
        header,
      );
    if (!start || header.length > 110 || (host && !contained)) continue;
    const func = start[2] === 'function';
    const names = start[4]!.trim() ? start[4]!.split(',').map((p) => p.trim()) : [];
    if (!names.length || names.length > 12 || names.includes(name) || new Set(names).size !== names.length)
      continue;
    if (
      names.some((n) => ['int', 'size', 'huge', 'kind', 'allocated', 'len', 'achar', 'index'].includes(n))
    )
      continue;
    let last = first + 1;
    for (; last < lines.length; last++) {
      const code = lines[last]!;
      if (
        code === 'contains' ||
        /^end\s*(?:function|subroutine)\b/.test(code) ||
        /\b(?:function|subroutine)\s+\w+\s*\(/.test(code)
      )
        break;
    }
    const finish = lines[last]?.replace(/\s/g, '');
    if (finish !== 'end' + start[2] && finish !== 'end' + start[2] + name) continue;
    const body = lines.slice(first + 1, last);
    if (
      body.some((s) =>
        /^(?:dimension|pointer|allocatable|optional|intent|target|external|value|common|equivalence)\b/.test(
          s,
        ),
      )
    )
      continue;
    const declared = declarations(body);
    if (!declared || !names.every((n) => declared.has(n))) continue;
    const args = names.map((n) => declared.get(n)!);
    if (!contained && args.some((a) => a.size === ':')) continue;
    const output = declared.get(start[5] ?? name);
    const result = func ? (start[1] ? integer(start[1]) : output?.type) : undefined;
    if (func && (!result || output?.size !== undefined)) continue;
    const binding: Binding = {
      name,
      line: first + 1,
      parameters: args.map((a) => (a.size === undefined ? 'int' : 'ints')),
      signature:
        name +
        '(' +
        args.map((a) => a.type + '[' + (a.size ?? '') + ']' + a.intent).join(',') +
        ')->' +
        (result ?? 'void'),
      ...(args.some((a) => typeof a.size === 'number')
        ? { parameterLengths: args.map((a) => (typeof a.size === 'number' ? a.size : null)) }
        : {}),
    };
    const renamed =
      header.replace(/((?:function|subroutine)\s+)[a-z]\w*/, '$1fav4original') +
      (func && !start[5] ? ' result(' + name + ')' : '');
    if (renamed.length > 132) continue;
    sites.push({ binding, args, result, first, last, header: renamed, external: !contained });
  }
  return sites.filter((t) => !duplicates.has(t.binding.name));
}

export const fortran: Adapter = {
  languages: ['fortran'],
  discover(text, file) {
    return inspect(text, file).map((t) => t.binding);
  },
  instrument(text, file, target, mode) {
    const site = inspect(text, file).find((t) => sameBinding(t.binding, target));
    if (site) return fortranProbe(text, site, mode);
  },
};
