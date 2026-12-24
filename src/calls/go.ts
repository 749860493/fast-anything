import type { Adapter, Shape } from './types.js';
import {
  arrayShape,
  declarations,
  identifier,
  sameBinding,
  sites,
  type FunctionSite,
  type NativeType,
} from './native.js';
import { imports, instrumentGo } from './go/runtime.js';

function scalar(name: string): Shape | undefined {
  if (/^int(?:8|16|32|64)?$/.test(name) || name === 'rune') return 'int';
  if (/^uint(?:8|16|32|64)?$/.test(name) || name === 'byte') return 'uint';
  if (name === 'float32' || name === 'float64') return 'float';
  if (name === 'bool' || name === 'string') return name;
}

const reserved = new Set(
  'any break case chan const continue default defer else error fallthrough for func go goto if import interface map package range return select struct switch type var'.split(
    ' ',
  ),
);

// A type the probe can walk by reflection: a named type of the package or of
// another one, behind any mix of pointers, slices, arrays and maps.
function walkable(parts: string[]): boolean {
  let i = 0;
  const walk = (): boolean => {
    const part = parts[i];
    if (part === undefined) return false;
    if (part === '*') {
      i++;
      return walk();
    }
    if (part === '[') {
      if (parts[i + 1] === ']') i += 2;
      else if (/^(?:0|[1-9]\d{0,4})$/.test(parts[i + 1] ?? '') && parts[i + 2] === ']') i += 3;
      else return false;
      return walk();
    }
    if (part === 'map') {
      if (parts[i + 1] !== '[') return false;
      i += 2;
      if (!walk() || parts[i] !== ']') return false;
      i++;
      return walk();
    }
    if (!identifier.test(part) || reserved.has(part)) return false;
    i++;
    if (parts[i] === '.') {
      if (!identifier.test(parts[i + 1] ?? '')) return false;
      i += 2;
    }
    // `List[int]`: a generic type is not read.
    return parts[i] !== '[';
  };
  return walk() && i === parts.length;
}

function goType(parts: string[], result = false): NativeType | undefined {
  const type = parts.join('');
  const shape = scalar(parts.at(-1) ?? '');
  if (shape && parts.length === 1) return { type, shape };
  if (shape && parts[0] === '[' && parts.at(-2) === ']') {
    if (parts.length === 3) return { type, shape: arrayShape(shape) };
    if (parts.length === 4 && /^(?:0|[1-9]\d{0,4})$/.test(parts[1]!) && Number(parts[1]) <= 16384)
      return { type, shape: arrayShape(shape), length: Number(parts[1]) };
  }
  // An error is written as its message; it is never an input.
  if (result && type === 'error') return { type, shape: 'json' };
  if (walkable(parts)) return { type, shape: 'json' };
}

// A single type annotation can apply to several Go parameters.
function parseGroup(parts: string[], names?: Set<string>): NativeType[] | undefined {
  const result: NativeType[] = [];
  let pending = 0;
  let start = 0;
  for (let i = 0; i <= parts.length; i++) {
    if (i !== parts.length && parts[i] !== ',') continue;
    if (i === parts.length && start === i) break;
    const item = parts.slice(start, i);
    start = i + 1;
    const unnamed = !names && !pending && goType(item, true);
    if (unnamed) {
      result.push(unnamed);
      continue;
    }
    const name = item.shift();
    if (!name || !identifier.test(name) || name === '_' || names?.has(name)) return;
    names?.add(name);
    pending++;
    if (!item.length) continue;
    const type = goType(item, !names);
    if (!type) return;
    while (pending) {
      result.push(type);
      pending--;
    }
  }
  if (!pending) return result;
}

function parse(parts: string[], name: string) {
  const end = parts.indexOf(')');
  if (name === 'init' || end < 0) return;
  const args = parseGroup(parts.slice(1, end), new Set([name]));
  const tail = parts.slice(end + 1);
  const results = tail[0] === '(' && tail.at(-1) === ')' ? parseGroup(tail.slice(1, -1)) : parseGroup(tail);
  if (args && results) return { args, results: results.map((r) => r.type) };
}

function inspect(text: string, file: string) {
  if (!file.endsWith('.go') || text.includes('_faV4')) return;
  const tokens = declarations(text, 'go');
  const pkg = tokens[1];
  if (tokens[0]?.value !== 'package' || !pkg || !identifier.test(pkg.value)) return;
  // Generated helpers use Go's predeclared types and functions. Avoid
  // selecting files that redefine them or import names through a dot.
  const used = new Set(['len', 'make', 'append', 'cap', 'nil', 'true', 'false', 'error', 'uintptr']);
  const methods = new Set<string>();
  for (const [i, t] of tokens.entries()) {
    if (t.value === 'func' && !t.depth && tokens[i + 1]?.value === '(') {
      let end = i + 2;
      while (tokens[end]?.depth) end++;
      const method = tokens[end + 1]?.value;
      if (tokens[end]?.value === ')' && method && tokens[end + 2]?.value === '(') methods.add(method);
    }
    if (tokens[i + 1]?.value === '<literal>' && t.value === '.') return;
    if (!used.has(t.value) && !scalar(t.value)) continue;
    if (
      ['type', 'var', 'func', 'const'].includes(tokens[i - 1]?.value ?? '') ||
      tokens[i + 1]?.value === '<literal>'
    )
      return;
  }
  // A function and a method of one name: neither can be picked by name alone.
  const free = new Set<string>();
  for (const [i, t] of tokens.entries())
    if (t.value === 'func' && !t.depth && tokens[i + 1]?.value !== '(')
      free.add(tokens[i + 1]?.value ?? '');
  return {
    offset: pkg.end,
    targets: [
      ...sites(tokens, 'func', parse, methods),
      ...receivers(tokens).filter((site) => !free.has(site.binding.name)),
    ].sort((a, b) => a.start - b.start),
  };
}

// Methods: `func (s *Shop) Total(min float64) float64`. The receiver is the
// first argument of the recorded call.
function receivers(tokens: ReturnType<typeof declarations>): FunctionSite[] {
  const found: FunctionSite[] = [];
  const seen = new Map<string, number>();
  for (const [pos, head] of tokens.entries()) {
    if (head.value !== 'func' || head.depth || tokens[pos + 1]?.value !== '(') continue;
    let close = pos + 2;
    while (tokens[close]?.depth) close++;
    const name = tokens[close + 1];
    if (tokens[close]?.value !== ')' || !name || !identifier.test(name.value)) continue;
    const receiver = tokens.slice(pos + 2, close).map((t) => t.value);
    const owner = receiver.at(-1) ?? '';
    const pointer = receiver.at(-2) === '*';
    const named = receiver.length - (pointer ? 2 : 1);
    if (!identifier.test(owner) || reserved.has(owner) || scalar(owner) || named < 0 || named > 1) continue;
    if (named && !identifier.test(receiver[0]!)) continue;
    const key = owner + '.' + name.value;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (tokens[close + 2]?.value !== '(') continue;
    let end = close + 3;
    while (end < tokens.length && end - close <= 256) {
      const t = tokens[end]!;
      if (!t.depth && ['{', ';', '}', 'func'].includes(t.value)) break;
      end++;
    }
    const body = tokens[end];
    if (body?.value !== '{' || body.depth) continue;
    const parsed = parse(
      tokens.slice(close + 2, end).map((t) => t.value),
      name.value,
    );
    if (!parsed) continue;
    const self: NativeType = { type: (pointer ? '*' : '') + owner, shape: 'json' };
    const args = [self, ...parsed.args];
    found.push({
      binding: {
        name: name.value,
        line: head.line,
        parameters: args.map((arg) => arg.shape),
        signature:
          key + '(' + args.map((arg) => arg.type).join(',') + ')->(' + parsed.results.join(',') + ')',
        ...(args.some((arg) => arg.length !== undefined)
          ? { parameterLengths: args.map((arg) => arg.length ?? null) }
          : {}),
      },
      start: head.start,
      name,
      body: body.end,
      args,
      results: parsed.results,
      owner,
    });
  }
  // One name, one definition in the file: two types with the same method stay out.
  const names = new Map<string, number>();
  for (const key of seen.keys()) {
    const name = key.slice(key.indexOf('.') + 1);
    names.set(name, (names.get(name) ?? 0) + seen.get(key)!);
  }
  return found.filter((site) => names.get(site.binding.name) === 1);
}

export const go: Adapter = {
  languages: ['go'],
  discover(text, file) {
    return inspect(text, file)?.targets.map((t) => t.binding) ?? [];
  },
  instrument(text, file, target, mode) {
    const source = inspect(text, file);
    const site = source?.targets.find((t) => sameBinding(t.binding, target));
    if (!source || !site) return;
    const edited = instrumentGo(text, site, mode);
    return edited.slice(0, source.offset) + imports(mode) + edited.slice(source.offset);
  },
};
