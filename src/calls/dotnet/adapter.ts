import type { Adapter, Binding, ProbeMode, Shape } from '../types.js';

export type Line = { raw: string; code: string; offset: number; line: number };
export type Parameter = { type: string; name: string; shape: Shape };
export type Site = { binding: Binding; params: Parameter[] };

export function parseType(name: string, value: string, vb: boolean): Parameter | undefined {
  const match = vb
    ? /^(Integer|Long|Boolean|String)\s*(\(\s*\))?$/i.exec(value.trim())
    : /^(int|int32|int64|bool|string)(?:\s*(\[\s*\])|(\s+array))?$/.exec(value.trim());
  if (!match) return;
  const array = !!(match[2] || match[3]);
  const key = match[1]!.toLowerCase();
  const base = key === 'string' ? 'string' : key.startsWith('bool') ? 'bool' : 'int';
  if (base === 'bool' && array) return;
  const type = match[1]! + (array ? (vb ? '()' : '[]') : '');
  return { name, type, shape: array ? (base === 'string' ? 'strings' : 'ints') : base };
}

// Both scanners accept single-line headers. Mask comments and strings while
// retaining offsets, including nested F# comments. Decline directives and
// multiline strings, whose indentation or active branch could change.
function lines(text: string, vb: boolean): Line[] | undefined {
  if (text.length > 2 * 1024 * 1024 || /__faCalls/i.test(text)) return;
  const result: Line[] = [];
  let blocks = 0,
    offset = 0;
  for (const raw of text.split('\n')) {
    if (result.length > 100000) return;
    let code = '';
    for (let i = 0; i < raw.length;) {
      const c = raw[i]!;
      if (!vb && raw.startsWith('(*', i)) {
        blocks++;
        code += '  ';
        i += 2;
        continue;
      }
      if (blocks && raw.startsWith('*)', i)) {
        blocks--;
        code += '  ';
        i += 2;
        continue;
      }
      if (blocks) {
        if (c === '"') return;
        code += ' ';
        i++;
        continue;
      }
      if (vb ? c === "'" : raw.startsWith('//', i)) break;
      if (c === '"') {
        const triple = !vb && raw.startsWith('"""', i);
        const verbatim = vb || raw[i - 1] === '@';
        const start = i;
        i += triple ? 3 : 1;
        while (i < raw.length) {
          if (verbatim && raw.startsWith('""', i)) i += 2;
          else if (triple ? raw.startsWith('"""', i) : raw[i] === '"') break;
          else i += !verbatim && !triple && raw[i] === '\\' ? 2 : 1;
        }
        if (i >= raw.length) return;
        i += triple ? 3 : 1;
        code += '~'.padEnd(i - start);
        continue;
      }
      code += c;
      i++;
    }
    if (vb && /^\s*rem(?:\s|$)/i.test(code)) code = '';
    if (/^\s*#/.test(code) || (vb && /(?:^|=|\bReturn)\s*<[?!a-z]/i.test(code))) return;
    if (!vb && (/^\s*\t/.test(code) || code.includes('\x60\x60'))) return;
    result.push({ raw, code, offset, line: result.length + 1 });
    offset += raw.length + 1;
  }
  return blocks ? undefined : result;
}

export function dotnet<T extends Site>(
  language: 'vb' | 'fsharp',
  parse: (lines: Line[]) => T[],
  emit: (text: string, target: T, mode: ProbeMode) => string,
): Adapter {
  const vb = language === 'vb';
  function inspect(text: string, file: string) {
    if (!(vb ? /\.vb$/i : /\.fsx?$/i).test(file)) return [];
    const source = lines(text, vb);
    return source ? parse(source) : [];
  }
  return {
    languages: [language],
    discover(text, file) {
      return inspect(text, file).map((t) => t.binding);
    },
    instrument(text, file, target, mode) {
      const site = inspect(text, file).find(
        ({ binding: b }) =>
          b.name === target.name &&
          b.line === target.line &&
          b.signature === target.signature &&
          b.parameters.join() === target.parameters.join() &&
          !target.parameterLengths,
      );
      return site && emit(text, site, mode);
    },
  };
}
