import { arrayShape, declarations, identifier, type NativeType, type Token } from '../native.js';
import type { Shape } from '../types.js';

// The value types a Rust probe can record and rebuild: numbers, strings,
// vectors, arrays, options, tuples, and the project's own structs and unit
// enums built from them. A struct from another file needs public fields.
export type Node =
  | { k: 'scalar'; name: string; shape: Shape }
  | { k: 'string' }
  | { k: 'vec' | 'slice' | 'option'; of: Node }
  | { k: 'array'; of: Node; n: number }
  | { k: 'tuple'; of: Node[] }
  | { k: 'result'; ok: Node; err: Node }
  | { k: 'named'; name: string; def: Def };
export type Def =
  | { k: 'struct'; fields: { name: string; type: Node }[] }
  | { k: 'tuple'; items: Node[] }
  | { k: 'enum'; variants: string[] }
  | { k: 'alias'; type: Node };

export function scalar(name: string): Shape | undefined {
  if (/^i(?:8|16|32|64|128|size)$/.test(name)) return 'int';
  if (/^u(?:8|16|32|64|128|size)$/.test(name)) return 'uint';
  if (name === 'f32' || name === 'f64') return 'float';
  if (name === 'bool') return 'bool';
}

type Raw = { kind: 'struct' | 'tuple' | 'enum' | 'alias'; body: string[]; generic: boolean };

// Top-level type definitions of one file, by name. A name can appear more
// than once (cfg variants): such a name is never used.
function definitions(text: string, tokens = declarations(text, 'rust')) {
  const found = new Map<string, Raw[]>();
  for (const [i, head] of tokens.entries()) {
    if (head.depth || !['struct', 'enum', 'type', 'union'].includes(head.value)) continue;
    const name = tokens[i + 1];
    if (!name || name.depth || !identifier.test(name.value)) continue;
    const next = tokens[i + 2];
    const add = (raw: Raw) => found.set(name.value, [...(found.get(name.value) ?? []), raw]);
    const none: Raw = { kind: 'struct', body: [], generic: true };
    if (!next || head.value === 'union') add(none);
    else if (head.value === 'type') {
      let end = i + 3;
      while (end < tokens.length && !(tokens[end]!.value === ';' && !tokens[end]!.depth)) end++;
      const body = tokens.slice(i + 3, end).map((t) => t.value);
      add(next.value === '=' ? { kind: 'alias', body, generic: false } : none);
    } else if (next.value === '{' && tokens[i + 3]?.value === '}') {
      const inner = declarations(text.slice(next.end, tokens[i + 3]!.start), 'rust');
      add({ kind: head.value as 'struct' | 'enum', body: inner.map((t) => t.value), generic: false });
    } else if (next.value === '(' && head.value === 'struct') {
      let end = i + 3;
      while (end < tokens.length && tokens[end]!.depth) end++;
      add({ kind: 'tuple', body: tokens.slice(i + 3, end).map((t) => t.value), generic: false });
    } else
      add(
        next.value === ';' && head.value === 'struct' ? { kind: 'struct', body: [], generic: false } : none,
      );
  }
  return found;
}

// Split on commas outside brackets and angle brackets.
function split(values: string[]): string[][] {
  const out: string[][] = [[]];
  let depth = 0;
  for (const v of values) {
    if ('([<'.includes(v)) depth++;
    else if (')]>'.includes(v)) depth--;
    if (v === ',' && !depth) out.push([]);
    else out.at(-1)!.push(v);
  }
  return out.filter((part) => part.length);
}

// Drop attributes and the visibility. Reports whether the item is visible
// outside its module.
function bare(part: string[]): { rest: string[]; open: boolean } {
  let i = 0;
  while (part[i] === '#') {
    let depth = 0;
    for (i++; i < part.length; i++) {
      if (part[i] === '[') depth++;
      else if (part[i] === ']' && !--depth) break;
    }
    i++;
  }
  const open = part[i] === 'pub';
  if (open) {
    i++;
    if (part[i] === '(') {
      while (i < part.length && part[i] !== ')') i++;
      i++;
    }
  }
  return { rest: part.slice(i), open };
}

export class Scope {
  private own;
  private others: Map<string, Raw[]>[] | undefined;
  private busy = new Set<string>();
  /** The type `Self` stands for, inside an impl. */
  self: string | undefined;

  constructor(
    text: string,
    tokens: Token[],
    private siblings?: () => string[],
  ) {
    this.own = definitions(text, tokens);
  }

  private lookup(name: string): { raw: Raw; foreign: boolean } | undefined {
    const here = this.own.get(name);
    if (here) return here.length === 1 ? { raw: here[0]!, foreign: false } : undefined;
    this.others ??= (this.siblings?.() ?? []).slice(0, 400).map((text) => definitions(text));
    const all = this.others.flatMap((defs) => defs.get(name) ?? []);
    return all.length === 1 ? { raw: all[0]!, foreign: true } : undefined;
  }

  /** A type of this crate that an impl block can belong to. */
  known(name: string): boolean {
    const found = this.lookup(name);
    return !!found && !found.raw.generic && found.raw.kind !== 'alias';
  }

  private named(written: string, foreign: boolean): Node | undefined {
    const name = written === 'Self' ? this.self : written;
    if (!name || this.busy.has(name) || this.busy.size > 6) return;
    const found = this.lookup(name);
    // A type of another file is only reachable by the name the function's own file uses for it.
    if (!found || found.raw.generic || (foreign && found.raw.kind !== 'alias')) return;
    const { raw } = found;
    const inner = foreign || found.foreign;
    this.busy.add(name);
    try {
      let def: Def | undefined;
      if (raw.kind === 'alias') {
        const type = this.whole(raw.body, inner);
        def = type && { k: 'alias', type };
      } else if (raw.kind === 'enum') {
        const variants = split(raw.body).map((part) => bare(part).rest);
        if (
          variants.length &&
          variants.every((v) => identifier.test(v[0] ?? '') && (v.length === 1 || v[1] === '='))
        )
          def = { k: 'enum', variants: variants.map((v) => v[0]!) };
      } else {
        const fields: { name: string; type: Node }[] = [];
        for (const [i, part] of split(raw.body).entries()) {
          const { rest, open } = bare(part);
          if (found.foreign && !open) return;
          const tuple = raw.kind === 'tuple';
          if (!tuple && (!identifier.test(rest[0] ?? '') || rest[1] !== ':')) return;
          const type = this.whole(tuple ? rest : rest.slice(2), inner);
          if (!type) return;
          fields.push({ name: tuple ? String(i) : rest[0]!, type });
        }
        def =
          raw.kind === 'tuple' ? { k: 'tuple', items: fields.map((f) => f.type) } : { k: 'struct', fields };
      }
      return def && { k: 'named', name, def };
    } finally {
      this.busy.delete(name);
    }
  }

  private whole(values: string[], foreign = false): Node | undefined {
    const parsed = this.type(values, 0, foreign);
    return parsed && parsed[1] === values.length ? parsed[0] : undefined;
  }

  private type(v: string[], i: number, foreign: boolean): [Node, number] | undefined {
    const head = v[i];
    if (!head) return;
    const shape = scalar(head);
    if (shape) return [{ k: 'scalar', name: head, shape }, i + 1];
    if (head === 'String') return [{ k: 'string' }, i + 1];
    if ((head === 'Vec' || head === 'Option') && v[i + 1] === '<') {
      const inner = this.type(v, i + 2, foreign);
      if (!inner || v[inner[1]] !== '>') return;
      // null already means "no value": an option of an option cannot be told apart.
      if (head === 'Option' && strip(inner[0]).k === 'option') return;
      return [{ k: head === 'Vec' ? 'vec' : 'option', of: inner[0] }, inner[1] + 1];
    }
    if (head === 'Result' && v[i + 1] === '<') {
      const ok = this.type(v, i + 2, foreign);
      const err = ok && v[ok[1]] === ',' ? this.type(v, ok[1] + 1, foreign) : undefined;
      if (!ok || !err || v[err[1]] !== '>') return;
      return [{ k: 'result', ok: ok[0], err: err[0] }, err[1] + 1];
    }
    if (head === '[') {
      const inner = this.type(v, i + 1, foreign);
      if (!inner) return;
      const [of, at] = inner;
      if (v[at] === ']') return [{ k: 'slice', of }, at + 1];
      const size = v[at + 1] ?? '';
      if (v[at] !== ';' || !/^\d{1,5}$/.test(size) || Number(size) > 16384 || v[at + 2] !== ']') return;
      return [{ k: 'array', of, n: Number(size) }, at + 3];
    }
    if (head === '(') {
      const items: Node[] = [];
      let at = i + 1;
      let comma = false;
      while (v[at] !== ')') {
        const inner = this.type(v, at, foreign);
        if (!inner || items.length >= 4) return;
        items.push(inner[0]);
        at = inner[1];
        comma = v[at] === ',';
        if (comma) at++;
        else if (v[at] !== ')') return;
      }
      if (!items.length) return;
      return [items.length === 1 && !comma ? items[0]! : { k: 'tuple', of: items }, at + 1];
    }
    if (!identifier.test(head) || v[i + 1] === '<' || v[i + 1] === ':') return;
    const named = this.named(head, foreign);
    return named && [named, i + 1];
  }

  /** A parameter or result type as written, or undefined when a probe cannot carry it. */
  value(parts: string[], input: boolean): NativeType | undefined {
    const rest = [...parts];
    let borrow = '';
    if (input && rest[0] === '&') {
      rest.shift();
      borrow = '&';
      if ((rest[0] as string) === 'mut') {
        rest.shift();
        borrow = '&mut ';
      }
    }
    const type = borrow + rest.join('');
    if (borrow && rest.length === 1 && rest[0] === 'str')
      return { type, shape: 'string', local: 'String', copy: false };
    const node = this.whole(rest);
    // A slice only exists behind a reference; nothing else may hold one.
    if (!node || (node.k === 'slice') !== (borrow !== '' && rest[0] === '[' && node.k === 'slice')) return;
    if (holds(node.k === 'slice' ? node.of : node, 'slice')) return;
    const flat = strip(node);
    const element =
      flat.k === 'vec' || flat.k === 'slice' || flat.k === 'array' ? strip(flat.of) : undefined;
    const shape: Shape =
      flat.k === 'scalar'
        ? flat.shape
        : flat.k === 'string'
          ? 'string'
          : element?.k === 'scalar'
            ? arrayShape(element.shape)
            : element?.k === 'string'
              ? 'strings'
              : 'json';
    return {
      type,
      shape,
      local: local(node),
      copy: flat.k === 'scalar',
      node,
      ...(flat.k === 'array' && element?.k === 'scalar' ? { length: flat.n } : {}),
    };
  }

  /** The receiver of a method: `self`, `&self` or `&mut self`. */
  receiver(borrow: string): NativeType | undefined {
    const node = this.named('Self', false);
    if (!node || node.k !== 'named' || node.def.k === 'alias') return;
    return { type: borrow + node.name, shape: 'json', local: local(node), copy: false, node, self: true };
  }
}

const strip = (node: Node): Node =>
  node.k === 'named' && node.def.k === 'alias' ? strip(node.def.type) : node;

function children(node: Node): Node[] {
  switch (node.k) {
    case 'vec':
    case 'slice':
    case 'option':
    case 'array':
      return [node.of];
    case 'tuple':
      return node.of;
    case 'result':
      return [node.ok, node.err];
    case 'named': {
      const d = node.def;
      return d.k === 'alias'
        ? [d.type]
        : d.k === 'struct'
          ? d.fields.map((f) => f.type)
          : d.k === 'tuple'
            ? d.items
            : [];
    }
    default:
      return [];
  }
}

const holds = (node: Node, kind: Node['k']): boolean =>
  node.k === kind || children(node).some((n) => holds(n, kind));

// The type as the probe's own module names it: owned, with the project's
// types reached through the parent module. An alias is written out.
export function local(node: Node): string {
  switch (node.k) {
    case 'scalar':
      return node.name;
    case 'string':
      return 'String';
    case 'vec':
    case 'slice':
      return 'Vec<' + local(node.of) + '>';
    case 'option':
      return 'Option<' + local(node.of) + '>';
    case 'array':
      return '[' + local(node.of) + ';' + node.n + ']';
    case 'tuple':
      return '(' + node.of.map((n) => local(n) + ',').join('') + ')';
    case 'result':
      return 'Result<' + local(node.ok) + ',' + local(node.err) + '>';
    case 'named':
      return node.def.k === 'alias' ? local(node.def.type) : 'super::' + node.name;
  }
}

type Own = Exclude<Def, { k: 'alias' }>;
function named(node: Node, out: Map<string, Own>) {
  if (node.k === 'named' && node.def.k !== 'alias') {
    if (out.has(node.name)) return;
    out.set(node.name, node.def);
  }
  for (const n of children(node)) named(n, out);
}

/** Encoders, and for a replay decoders, of the project's types these values use. */
export function codecs(nodes: Node[], decode: boolean): string {
  const all = new Map<string, Own>();
  for (const node of nodes) named(node, all);
  let out = '';
  for (const [name, d] of all) {
    const path = 'super::' + name;
    let put: string, get: string;
    if (d.k === 'enum') {
      put =
        'match self {' + d.variants.map((v) => `${path}::${v} => out.push("\\"${v}\\""),`).join('') + '}';
      get =
        'let s = String::get(r)?; match s.as_str() {' +
        d.variants.map((v) => `"${v}" => Some(${path}::${v}),`).join('') +
        '_ => None }';
    } else {
      const fields = d.k === 'struct' ? d.fields.map((f) => f.name) : d.items.map((_, i) => String(i));
      const [open, close] = d.k === 'struct' ? ['{', '}'] : ['[', ']'];
      const label = (f: string) => (d.k === 'struct' ? `out.push("\\"${f}\\":")?;` : '');
      const key = (f: string) => (d.k === 'struct' ? `r.expect("\\"${f}\\"")?; r.expect(":")?;` : '');
      put =
        `out.push("${open}")?;` +
        fields.map((f, i) => (i ? 'out.push(",")?;' : '') + label(f) + `self.${f}.put(out)?;`).join('') +
        `out.push("${close}")`;
      get =
        `r.expect("${open}")?;` +
        fields.map((f, i) => (i ? 'r.expect(",")?;' : '') + key(f) + `let v${i} = Get::get(r)?;`).join('') +
        `r.expect("${close}")?; Some(` +
        (d.k === 'struct'
          ? `${path} {` + fields.map((f, i) => `${f}: v${i},`).join('') + '}'
          : `${path}(` + fields.map((_, i) => `v${i},`).join('') + ')') +
        ')';
    }
    out += `\n    impl Put for ${path} { fn put(&self, out: &mut Output) -> Option<()> { ${put} } }`;
    if (decode)
      out += `\n    impl Get for ${path} { fn get(r: &mut Reader<'_>) -> Option<Self> { ${get} } }`;
  }
  return out + '\n';
}
