import type { Adapter, Binding } from './types.js';
import { sameBinding } from './native.js';
import { nimProbe } from './scientific/nim.js';

type Parameter = { name: string; type: string; element: string; vector: boolean };
export type NimProc = {
  binding: Binding;
  start: number;
  end: number;
  args: Parameter[];
  result?: Parameter;
  header: string;
};
const canonical = (id: string) => id.replaceAll('_', '').toLowerCase();

function param(name: string, raw: string, output = false): Parameter | undefined {
  const match = /^(var\s+)?(?:(seq|openArray)\s*\[\s*)?(int(?:8|16|32|64)?|uint(?:8|16|32))\s*(\])?$/.exec(
    raw.trim(),
  );
  if (!match || !!match[2] !== !!match[4] || (output && (match[1] || match[2] === 'openArray'))) return;
  const element = match[3]!;
  return {
    name,
    element,
    vector: !!match[2],
    type: (match[1] ? 'var ' : '') + (match[2] ? match[2] + '[' + element + ']' : element),
  };
}

function inspect(text: string, file: string) {
  const found: NimProc[] = [];
  // Indentation is significant. Ignore ordinary comments and strings, and
  // decline files where a declaration could be inside a multiline literal.
  if (
    !file.endsWith('.nim') ||
    text.length > 2_000_000 ||
    /"""|#\[|\x60/.test(text) ||
    canonical(text).includes('fav4')
  )
    return found;
  const seen = new Set(),
    duplicates = new Set();
  let start = 0,
    line = 0;
  for (const raw of text.split('\n')) {
    line++;
    const offset = start;
    start += raw.length + 1;
    const declaration = /^\s*(?:proc|template|macro|func|iterator|converter|method)\s+([A-Za-z]\w*)/.exec(
      raw,
    );
    if (!declaration) continue;
    const name = declaration[1]!;
    const key = canonical(name);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
    const head = /^proc\s+([A-Za-z]\w*)\*?\s*\(([^()]*)\)\s*(?::\s*([^=#]+))?\s*=/.exec(raw);
    if (!head || key === 'main') continue;
    const args: Parameter[] = [];
    const names = new Set([key, 'result']);
    const pending: string[] = [];
    let valid = true;
    for (const piece of head[2]!.split(/[,;]/)) {
      const item = /^\s*([A-Za-z]\w*)\s*(?::\s*(.+))?$/.exec(piece);
      if (!item || names.has(canonical(item[1]!))) {
        valid = false;
        break;
      }
      names.add(canonical(item[1]!));
      pending.push(item[1]!);
      if (!item[2]) continue;
      for (const id of pending) {
        const arg = param(id, item[2]);
        if (!arg) {
          valid = false;
          break;
        }
        args.push(arg);
      }
      pending.length = 0;
    }
    const returnType = head[3]?.trim();
    const result = returnType && returnType !== 'void' ? param('result', returnType, true) : undefined;
    if (
      !valid ||
      pending.length ||
      !args.length ||
      args.length > 12 ||
      (returnType && returnType !== 'void' && !result)
    )
      continue;
    if (args.filter((a) => a.vector).length > 1 && args.some((a) => a.vector && a.type.startsWith('var ')))
      continue;
    const binding: Binding = {
      name,
      line,
      parameters: args.map((a) =>
        a.vector
          ? a.element.startsWith('u')
            ? 'uints'
            : 'ints'
          : a.element.startsWith('u')
            ? 'uint'
            : 'int',
      ),
      signature: name + '(' + args.map((a) => a.type).join(',') + ')->' + (result?.type ?? 'void'),
    };
    found.push({ binding, start: offset, end: offset + head[0].length, args, result, header: head[0] });
  }
  return found.filter((t) => !duplicates.has(canonical(t.binding.name)));
}

export const nim: Adapter = {
  languages: ['nim'],
  discover(text, file) {
    return inspect(text, file).map((t) => t.binding);
  },
  instrument(text, file, target, mode) {
    const site = inspect(text, file).find((t) => sameBinding(t.binding, target));
    if (site) return nimProbe(text, site, mode);
  },
};
