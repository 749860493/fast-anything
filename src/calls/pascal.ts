import type { Adapter, Binding } from './types.js';
import { sameBinding } from './native.js';
import { pascalProbe } from './scientific/pascal.js';

type Argument = { name: string; type: string; vector: boolean; modifier: string };
export type PascalSite = {
  binding: Binding;
  args: Argument[];
  result?: string;
  start: number;
  body: number;
  uses: [number, string];
};

const integer = /^(?:shortint|smallint|longint|integer|int64)$/;

function parameters(raw: string, name: string) {
  const args: Argument[] = [];
  const names = new Set([name, 'result']);
  for (const group of raw.split(';')) {
    const match =
      /^\s*(?:(const|var)\s+)?([a-z]\w*(?:\s*,\s*[a-z]\w*)*)\s*:\s*(array\s+of\s+)?([a-z]\w*)\s*$/.exec(
        group,
      );
    if (!match || !integer.test(match[4]!)) return;
    for (const id of match[2]!.split(/\s*,\s*/)) {
      if (names.has(id)) return;
      names.add(id);
      args.push({ name: id, type: match[4]!, vector: !!match[3], modifier: match[1] ?? '' });
    }
  }
  if (
    args.length > 12 ||
    (args.some((a) => a.modifier === 'var') && args.filter((a) => a.modifier !== '').length > 1)
  )
    return;
  return args;
}

function inspect(text: string, file: string): PascalSite[] {
  if (!/\.(pas|pp)$/i.test(file) || text.length > 2_000_000 || /fav4/i.test(text)) return [];
  let unsupported = false;
  const code = text
    .replace(/\{[^}]*\}|\(\*[\s\S]*?\*\)|\/\/[^\n]*|'(?:''|[^'\r\n])*'/g, (token) => {
      if (
        (token.startsWith('{$') && !/^\{\$(?:mode\s+(?:objfpc|delphi)|h[+-])\s*\}$/i.test(token)) ||
        token.startsWith('(*$') ||
        (token.startsWith('{') && token.slice(1).includes('{')) ||
        (token.startsWith('(*') && token.slice(2).includes('(*'))
      )
        unsupported = true;
      return token.replace(/[^\n]/g, ' ');
    })
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (
    unsupported ||
    /[{}']|\(\*|\*\)|\b(?:unit|class|object|record|overload|forward|external|operator|asm|generic)\b/.test(
      code,
    )
  )
    return [];
  const program = /^\s*program\s+[a-z]\w*\s*;\s*/.exec(code);
  if (!program || !/\bend\s*\.\s*$/.test(code)) return [];
  const offset = program[0].length;
  const imports = /^uses\s+([^;]+);/.exec(code.slice(offset));
  const uses: [number, string] = imports
    ? [offset + 4, /\bsysutils\b/.test(imports[1]!) ? '' : ' SysUtils,']
    : [offset, 'uses SysUtils;\n'];
  const header = /\b(function|procedure)\s+([a-z]\w*)\s*\(([^()]*)\)\s*(?::\s*([a-z]\w*)\s*)?;/g;
  const candidates: PascalSite[] = [];
  const names = new Set<string>(),
    duplicates = new Set<string>();
  for (const token of code.matchAll(/\b(?:function|procedure)\s+([a-z]\w*)/g)) {
    const name = token[1]!;
    if (names.has(name)) duplicates.add(name);
    names.add(name);
    const start = token.index;
    const body = /\bbegin\b/g;
    body.lastIndex = start;
    if (
      !body.exec(code) ||
      /\b(?:function|procedure)\b/.test(code.slice(start + token[0].length, body.lastIndex))
    )
      return [];
    header.lastIndex = start;
    const match = header.exec(code);
    if (!match || match.index !== start) continue;
    const result = match[4];
    if (match[1] === 'function' ? !result || !integer.test(result) : !!result) continue;
    const locals = code.slice(header.lastIndex, body.lastIndex - 5).trim();
    if (locals && !/^(?:const|var|type|label)\b/.test(locals)) continue;
    const args = parameters(match[3]!, name);
    if (!args) continue;
    const binding: Binding = {
      name,
      line: code.slice(0, start).split('\n').length,
      parameters: args.map((a) => (a.vector ? 'ints' : 'int')),
      signature:
        name +
        '(' +
        args.map((a) => a.modifier + ' ' + (a.vector ? 'array of ' : '') + a.type).join(',') +
        ')->' +
        (result ?? 'void'),
    };
    candidates.push({ binding, args, result, start, body: body.lastIndex, uses });
  }
  return candidates.filter((c) => !duplicates.has(c.binding.name));
}

export const pascal: Adapter = {
  languages: ['pascal'],
  discover(text, file) {
    return inspect(text, file).map((t) => t.binding);
  },
  instrument(text, file, target, mode) {
    const site = inspect(text, file).find((t) => sameBinding(t.binding, target));
    if (site) return pascalProbe(text, site, mode);
  },
};
