import type { Adapter } from './types.js';
import { declarations, identifier, sameBinding, sites, type NativeType, type Token } from './native.js';
import { zigProbe } from './scientific/zig.js';

function integer(parts: string[]): NativeType | undefined {
  const name = parts.at(-1)!;
  if (!/^[iu](?:8|16|32|64|size)$/.test(name)) return;
  const signed = name.startsWith('i');
  if (parts.length === 1) return { type: name, shape: signed ? 'int' : 'uint' };
  if (parts[0] !== '[') return;
  const shape = signed ? 'ints' : 'uints';
  if (parts[1] === ']') {
    if (parts.length === 3) return { type: '[]' + name, shape };
    if (parts.length === 4 && parts[2] === 'const') return { type: '[]const ' + name, shape };
  }
  if (
    parts.length === 4 &&
    parts[2] === ']' &&
    /^(?:0|[1-9]\d{0,4})$/.test(parts[1]!) &&
    Number(parts[1]) <= 16384
  )
    return { type: parts.join(''), shape, length: Number(parts[1]) };
}

function parse(parts: string[], name: string, previous?: string) {
  if (previous && ![';', '}', 'pub'].includes(previous)) return;
  const end = parts.indexOf(')');
  if (end < 0) return;
  const names = new Set([name]);
  const args: NativeType[] = [];
  let start = 1;
  for (let i = 1; i <= end; i++) {
    if (i !== end && parts[i] !== ',') continue;
    if (i === end && start === end) break;
    const id = parts[start]!;
    if (!identifier.test(id) || id === '_' || names.has(id) || parts[start + 1] !== ':') return;
    names.add(id);
    const arg = integer(parts.slice(start + 2, i));
    if (!arg) return;
    args.push(arg);
    start = i + 1;
  }
  // With mutable slices, another slice could alias the same storage.
  const slices = args.filter((a) => a.type.startsWith('[]'));
  if (slices.length > 1 && slices.some((a) => !a.type.startsWith('[]const '))) return;
  const output = parts.slice(end + 1);
  if (output.join('') === 'void') return { args, results: [] };
  const result = integer(output);
  if (result) return { args, results: [result.type] };
}

// Modern Zig receives its environment and I/O explicitly at main. Use that
// context in the disposable file without changing the project's build flags.
function entry(tokens: Token[]) {
  const matches = tokens.flatMap((t, i) =>
    !t.depth && t.value === 'fn' && tokens[i + 1]?.value === 'main' ? [i] : [],
  );
  if (matches.length !== 1) return;
  const at = matches[0]!;
  if (tokens[at - 1]?.value !== 'pub' || tokens[at + 2]?.value !== '(') return;
  const param = tokens[at + 3];
  if (!param) return;
  const empty = param.value === ')';
  let i = at + 3;
  if (!empty) {
    if (
      !identifier.test(param.value) ||
      tokens
        .slice(i + 1, i + 7)
        .map((t) => t.value)
        .join('') !== ':std.process.Init'
    )
      return;
    i += 7;
    if (tokens[i]?.value === ',') i++;
  }
  if (tokens[i++]?.value !== ')') return;
  if (tokens[i]?.value === '!') i++;
  if (tokens[i++]?.value !== 'void' || tokens[i]?.value !== '{') return;
  const init = empty || param.value === '_' ? 'faV4Init' : param.value;
  const edits: [number, number, string][] = [
    [tokens[i]!.end, tokens[i]!.end, `\nfaV4Probe.setup(${init});\n`],
  ];
  if (empty) edits.push([param.start, param.start, 'faV4Init: @import("std").process.Init']);
  else if (param.value === '_') edits.push([param.start, param.end, init]);
  return edits;
}

function inspect(text: string, file: string) {
  if (!file.endsWith('.zig') || text.includes('faV4')) return;
  const nested = new Set<string>();
  const tokens = declarations(text, 'zig', nested);
  const main = entry(tokens);
  if (main) return { main, targets: sites(tokens, 'fn', parse, nested) };
}
export const zig: Adapter = {
  languages: ['zig'],
  discover(text, file) {
    return inspect(text, file)?.targets.map((t) => t.binding) ?? [];
  },
  instrument(text, file, target, mode) {
    const source = inspect(text, file);
    const site = source?.targets.find((t) => sameBinding(t.binding, target));
    if (!source || !site) return;
    const probe = zigProbe(site, mode);
    const edits = [...source.main, probe.edit];
    for (const [start, end, code] of edits.sort((a, b) => b[0] - a[0]))
      text = text.slice(0, start) + code + text.slice(end);
    return text + '\n' + probe.runtime + '\n';
  },
};
