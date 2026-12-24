import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Adapter } from './types.js';
import {
  declarations,
  identifier,
  sameBinding,
  sites,
  type FunctionSite,
  type NativeType,
} from './native.js';
import { instrumentRust } from './rust/runtime.js';
import { Scope, scalar } from './rust/types.js';

// The other sources of the crate that holds the file. A signature may name a
// struct that another module defines.
function siblings(root: string, file: string): string[] {
  let crate: string | undefined;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(root, dir, 'Cargo.toml'))) crate = dir;
    if (crate !== undefined || dir === '.' || dir === dirname(dir)) break;
  }
  const self = resolve(root, file);
  const texts: string[] = [];
  let bytes = 16 * 1024 * 1024;
  const walk = (dir: string, deep: boolean) => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (texts.length >= 400 || bytes <= 0) return;
      const path = join(dir, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory() && deep && name !== 'target' && !name.startsWith('.')) walk(path, deep);
      if (!stat?.isFile() || !name.endsWith('.rs') || stat.size > 2_000_000 || resolve(path) === self)
        continue;
      bytes -= stat.size;
      texts.push(readFileSync(path, 'utf8'));
    }
  };
  if (crate === undefined) walk(join(root, dirname(file)), false);
  else walk(existsSync(join(root, crate, 'src')) ? join(root, crate, 'src') : join(root, crate), true);
  return texts;
}

// Split a parameter list on the commas that are not inside a type.
function parameters(parts: string[]): string[][] {
  const out: string[][] = [[]];
  let depth = 0;
  for (const part of parts) {
    if ('([<'.includes(part)) depth++;
    else if (')]>'.includes(part)) depth--;
    if (part === ',' && !depth) out.push([]);
    else out.at(-1)!.push(part);
  }
  if (!out.at(-1)!.length) out.pop(); // a trailing comma
  return out;
}

const parser =
  (scope: Scope, method: boolean) => (parts: string[], name: string, previous: string | undefined) => {
    if (previous && ![';', '}', ']', 'pub', ')'].includes(previous)) return;
    let end = 0;
    for (let depth = 0; end < parts.length; end++) {
      if (parts[end] === '(') depth++;
      else if (parts[end] === ')' && !--depth) break;
    }
    if (end >= parts.length) return;
    const args: NativeType[] = [];
    const names = new Set([name]);
    for (const [i, param] of parameters(parts.slice(1, end)).entries()) {
      const receiver = method && !i && param.at(-1) === 'self' ? param.slice(0, -1).join(' ') : undefined;
      if (receiver !== undefined) {
        if (!['', 'mut', '&', '& mut'].includes(receiver)) return;
        const self = scope.receiver(receiver.startsWith('&') ? (receiver === '&' ? '&' : '&mut ') : '');
        if (!self) return;
        args.push(self);
        continue;
      }
      if (param[0] === 'mut') param.shift();
      const id = param.shift();
      if (!id || !identifier.test(id) || id === '_' || id === 'self' || names.has(id)) return;
      if (param.shift() !== ':') return;
      names.add(id);
      const type = scope.value(param, true);
      if (!type) return;
      args.push(type);
    }
    if (args.length > 32) return;
    if (end === parts.length - 1) return { args, results: [] };
    if (parts[end + 1] !== '->') return;
    const written = parts.slice(end + 2);
    if (written.join('') === '()') return { args, results: [] };
    const output = scope.value(written, false);
    if (output) return { args, results: [output.type], output };
  };

function inspect(text: string, file: string, root?: string): FunctionSite[] {
  if (!file.endsWith('.rs')) return [];
  const nested = new Set<string>();
  const tokens = declarations(text, 'rust', nested);
  for (const [i, t] of tokens.entries()) {
    if (['no_std', 'no_core', 'no_implicit_prelude'].includes(t.value)) return [];
    if (!scalar(t.value) && !['str', 'Vec', 'String', 'Option', 'Result'].includes(t.value)) continue;
    if (['type', 'struct', 'enum', 'union', 'trait', 'as'].includes(tokens[i - 1]?.value ?? '')) return [];
  }
  const scope = new Scope(text, tokens, root === undefined ? undefined : () => siblings(root, file));
  const found = sites(tokens, 'fn', parser(scope, false), nested);
  // Methods and associated functions of `impl Type { ... }` at file scope.
  for (const [i, head] of tokens.entries()) {
    const [owner, open, close] = [tokens[i + 1], tokens[i + 2], tokens[i + 3]];
    if (head.value !== 'impl' || head.depth || !owner || open?.value !== '{' || close?.value !== '}')
      continue;
    if (!identifier.test(owner.value) || !scope.known(owner.value)) continue;
    const inner = declarations(text.slice(open.end, close.start), 'rust').map((t) => ({
      ...t,
      start: t.start + open.end,
      end: t.end + open.end,
      line: t.line + open.line - 1,
    }));
    scope.self = owner.value;
    for (const site of sites(inner, 'fn', parser(scope, true))) {
      site.owner = owner.value;
      site.binding.name = owner.value + '::' + site.binding.name;
      site.binding.signature = owner.value + '::' + site.binding.signature;
      found.push(site);
    }
    scope.self = undefined;
  }
  return found.filter((a) => found.filter((b) => b.binding.name === a.binding.name).length === 1);
}

export const rust: Adapter = {
  languages: ['rust'],
  discover(text, file, root) {
    return inspect(text, file, root).map((t) => t.binding);
  },
  instrument(text, file, target, mode, _inline, root) {
    const site = inspect(text, file, root).find((t) => sameBinding(t.binding, target));
    if (site) return instrumentRust(text, site, mode);
  },
};
