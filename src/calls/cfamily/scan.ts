// A deliberately small reader for C-family definitions. Anything that cannot be
// shown safe to call again from typed JSON is not offered as a binding.
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Binding, Shape } from '../types.js';

// A value a probe can write as JSON and build again.
export type Type =
  | { k: 'scalar'; element: 'int' | 'uint' | 'float' | 'bool'; storage: string; wide: boolean }
  | { k: 'enum'; storage: string }
  | { k: 'cstr' }
  | { k: 'string'; view: boolean }
  | { k: 'vector'; of: Type; span: boolean }
  | { k: 'array'; of: Type; n: number; std: boolean }
  | { k: 'struct'; storage: string; fields: { name: string; type: Type }[] };

// How a parameter reaches the function. A buffer is a pointer whose length is
// another parameter; a pointer without one points at a single value.
export type Parameter = {
  type: Type;
  pass: 'value' | 'ref' | 'pointer' | 'buffer';
  mutable: boolean; // the caller sees what the function writes
  count?: number; // position of the parameter that holds a buffer's length
  shape: Shape;
};

export type Definition = {
  binding: Binding;
  cpp: boolean;
  declaration: string; // wrapper header, with probe-owned parameter names
  parameters: Parameter[];
  result: Type | undefined; // undefined for void
  preludeAt: number;
  start: number;
  nameAt: number;
  end: number;
};

type Token = { text: string; start: number; line: number; conditional: number };
type Imported = (name: string) => boolean;

const TOKEN =
  /(?<space>\s+)|(?<comment>\/\/(?:\\\r?\n|[^\n])*|\/\*[\s\S]*?\*\/)|(?:u8|[uUL])?R"(?<raw>[^ ()\\\t\r\n"]{0,16})\([\s\S]*?\)\k<raw>"|(?:u8|[uUL])?"(?:\\[\s\S]|[^"\\\n])*"|(?:u8|[uUL])?'(?:\\[\s\S]|[^'\\\n])*'|\.?\d(?:[eEpP][+-]|'\w|[\w.])*|[A-Za-z_]\w*|::|&&|\.\.\.|[\s\S]/y;
const DIRECTIVE = /#(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*|\\\r?\n|[^\n])*/y;
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const KEYWORD = /^(?:bool|char|short|int|long|float|double|signed|unsigned|const)$/;
const SIGNED =
  /^(?:signed char|(?:signed )?(?:short|long|long long)(?: int)?|signed(?: int)?|int|int(?:8|16|32|64)_t|ptrdiff_t)$/;
const UNSIGNED =
  /^(?:unsigned(?: char| int| short(?: int)?| long(?: int)?| long long(?: int)?)?|uint(?:8|16|32|64)_t|size_t)$/;
const SPECIFIERS = new Set(
  'static inline extern "C" __host__ __inline __inline__ __forceinline'.split(' '),
);

function lex(source: string): { tokens: Token[]; macros: Set<string>; includes: string[] } | undefined {
  const tokens: Token[] = [];
  const macros = new Set<string>();
  const includes: string[] = [];
  let line = 1;
  let conditional = 0;
  let fresh = true;
  for (let at = 0; at < source.length;) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(source)!;
    let text = match[0];
    if (text === '#' && fresh) {
      DIRECTIVE.lastIndex = at;
      text = DIRECTIVE.exec(source)![0];
      const [, word = '', name = ''] = /^#\s*(\w*)\s*(\w*)/.exec(text) ?? [];
      if (/^(?:if|ifdef|ifndef)$/.test(word)) conditional++;
      else if (word === 'endif') conditional--;
      else if (word === 'define') macros.add(name);
      else if (word === 'include') {
        const local = /^#\s*include\s*"([^"\n]{1,200})"/.exec(text);
        if (local) includes.push(local[1]!);
      }
    } else if (match.groups?.space !== undefined) {
      fresh ||= text.includes('\n');
    } else if (match.groups?.comment === undefined) {
      // An unterminated literal or comment makes every later brace unreliable.
      if (text === '"' || text === "'" || (text === '/' && source[at + 1] === '*')) return;
      tokens.push({ text, start: at, line, conditional });
      fresh = false;
    }
    line += text.split('\n').length - 1;
    at += text.length;
  }
  return conditional === 0 ? { tokens, macros, includes } : undefined;
}

const LENGTH =
  /^(?:n|m|len|length|count|cnt|size|sz|num|total)$|(?:_|^)(?:n|len|length|count|cnt|size|num)$|^(?:n|num|len|count)_|(?:Len|Length|Count|Size|Num)$|^(?:n|num)[A-Z]/;

type Raw = { kind: 'struct' | 'enum' | 'alias' | 'opaque'; storage: string; body: string[] };

// The structs, enums and scalar aliases a file defines, by every name that
// reaches them (`struct Mesh` and `Mesh`).
function collectTypes(tokens: Token[], cpp: boolean, into: Map<string, Raw>) {
  const words = tokens.map((token) => token.text);
  const closing = new Map<number, number>();
  const open: number[] = [];
  for (const [i, word] of words.entries()) {
    if (word === '{') open.push(i);
    else if (word === '}') {
      const from = open.pop();
      if (from !== undefined) closing.set(from, i);
    }
  }
  const add = (name: string | undefined, raw: Raw) => {
    if (!name || !IDENTIFIER.test(name.split(' ').at(-1)!)) return;
    // Two different definitions of one name: neither can be trusted.
    into.set(name, into.has(name) ? { ...raw, kind: 'opaque' } : raw);
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === 'using' && IDENTIFIER.test(words[i + 1] ?? '') && words[i + 2] === '=') {
      const end = words.indexOf(';', i);
      if (end > 0)
        add(words[i + 1], { kind: 'alias', storage: words[i + 1]!, body: words.slice(i + 3, end) });
      continue;
    }
    const typedef = word === 'typedef';
    const at = typedef ? i + 1 : i;
    const keyword = words[at]!;
    if (!/^(?:struct|class|union|enum)$/.test(keyword)) {
      if (typedef) {
        const end = words.indexOf(';', i);
        const body = end > 0 ? words.slice(i + 1, end - 1) : [];
        if (end > 0 && !body.includes('(') && !body.includes('{'))
          add(words[end - 1], { kind: 'alias', storage: words[end - 1]!, body });
      }
      continue;
    }
    let cursor = at + 1;
    if (keyword === 'enum' && /^(?:class|struct)$/.test(words[cursor] ?? '')) cursor++;
    const tag = IDENTIFIER.test(words[cursor] ?? '') ? words[cursor++] : undefined;
    if (keyword === 'enum' && words[cursor] === ':')
      while (cursor < words.length && words[cursor] !== '{' && words[cursor] !== ';') cursor++;
    if (words[cursor] === 'final') cursor++;
    const inherits = words[cursor] === ':';
    if (inherits) while (cursor < words.length && words[cursor] !== '{' && words[cursor] !== ';') cursor++;
    const close = words[cursor] === '{' ? closing.get(cursor) : undefined;
    if (close === undefined) continue;
    // A template, a base class or a union has a layout this reader cannot rebuild.
    let back = at - 1;
    while (back >= 0 && !/^[;{}]$/.test(words[back]!)) back--;
    const templated = words.slice(back + 1, at).includes('template');
    const kind: Raw['kind'] =
      keyword === 'enum' ? 'enum' : keyword === 'union' || templated || inherits ? 'opaque' : 'struct';
    const body =
      keyword === 'class'
        ? ['private', ':', ...words.slice(cursor + 1, close)]
        : words.slice(cursor + 1, close);
    if (tag) {
      add(`${keyword === 'class' ? 'struct' : keyword} ${tag}`, {
        kind,
        storage: `${keyword} ${tag}`,
        body,
      });
      if (cpp) add(tag, { kind, storage: tag, body });
    }
    if (typedef && words[close + 2] === ';')
      add(words[close + 1], { kind, storage: words[close + 1]!, body });
    i = close;
  }
}

class Types {
  private busy = new Set<string>();
  constructor(
    private raw: Map<string, Raw>,
    private cpp: boolean,
    private imported: Imported,
  ) {}

  private named(name: string): Type | undefined {
    const raw = this.raw.get(name);
    if (!raw || raw.kind === 'opaque' || this.busy.has(name) || this.busy.size > 8) return;
    if (raw.kind === 'enum') return { k: 'enum', storage: raw.storage };
    this.busy.add(name);
    try {
      if (raw.kind === 'alias') return this.value(raw.body);
      const fields = this.fields(raw.body);
      return fields?.length ? { k: 'struct', storage: raw.storage, fields } : undefined;
    } finally {
      this.busy.delete(name);
    }
  }

  // Data members in order. Functions are skipped; anything private, static-free
  // oddities such as bit-fields, pointers and nested types make the struct unusable.
  private fields(body: string[]): { name: string; type: Type }[] | undefined {
    const out: { name: string; type: Type }[] = [];
    let open = true;
    let statement: string[] = [];
    let depth = 0;
    let block = false;
    for (const word of [...body, ';']) {
      if (word === '{') depth++;
      if (depth) {
        block = true;
        if (word === '}') {
          depth--;
          // A function body ends its statement without a semicolon.
          if (!depth && statement.includes('(')) {
            statement = [];
            block = false;
          }
        }
        continue;
      }
      if (word === ':' && statement.length === 1 && /^(?:public|private|protected)$/.test(statement[0]!)) {
        open = statement[0] === 'public';
        statement = [];
        continue;
      }
      if (word !== ';') {
        statement.push(word);
        continue;
      }
      const words = statement;
      const braces = block;
      statement = [];
      block = false;
      if (!words.length) continue;
      const first = words[0]!;
      // Member functions, static members and nested names are not part of the value.
      if (words.includes('(') || /^(?:static|using|typedef|friend|template|constexpr)$/.test(first))
        continue;
      if (braces || words.includes(':') || words.includes('*') || words.includes('&')) return;
      if (!open) return;
      const equals = words.indexOf('=');
      const plain = equals < 0 ? words : words.slice(0, equals);
      // `float x, y, z[3]`: one type, then declarators.
      const groups: string[][] = [[]];
      let nested = 0;
      for (const w of plain) {
        if (/^[<([]$/.test(w)) nested++;
        else if (/^[>)\]]$/.test(w)) nested--;
        if (w === ',' && !nested) groups.push([]);
        else groups.at(-1)!.push(w);
      }
      const head = groups[0]!;
      let split = head.length - 1;
      while (split > 0 && head[split] === ']') split = head.lastIndexOf('[', split) - 1;
      if (split < 1 || !IDENTIFIER.test(head[split]!)) return;
      const base = this.value(head.slice(0, split));
      if (!base) return;
      for (const [i, group] of groups.entries()) {
        const declarator = i ? group : head.slice(split);
        const name = declarator[0];
        if (!name || !IDENTIFIER.test(name) || KEYWORD.test(name)) return;
        const sizes: number[] = [];
        for (let at = 1; at < declarator.length; at += 3) {
          const size = declarator[at + 1] ?? '';
          if (declarator[at] !== '[' || declarator[at + 2] !== ']' || !/^\d{1,5}$/.test(size)) return;
          if (!Number(size) || Number(size) > 16384) return;
          sizes.push(Number(size));
        }
        let type = base;
        for (const n of sizes.reverse()) type = { k: 'array', of: type, n, std: false };
        out.push({ name, type });
        if (out.length > 64) return;
      }
    }
    return out;
  }

  /** A type without `const`, `&` or `*`. */
  value(words: string[]): Type | undefined {
    const base = [...words];
    const standard = this.cpp && base[0] === 'std' && base[1] === '::';
    if (standard) base.splice(0, 2);
    const [head = '', next] = base;
    const library = this.cpp && (standard || this.imported(head));
    if (library && /^(?:vector|span|array)$/.test(head) && next === '<' && base.at(-1) === '>') {
      let inner = base.slice(2, -1);
      let size: number | undefined;
      if (head === 'array') {
        const comma = inner.lastIndexOf(',');
        size =
          /^\d{1,5}$/.test(inner[comma + 1] ?? '') && comma === inner.length - 2
            ? Number(inner[comma + 1])
            : 0;
        if (comma < 1 || !size || size > 16384) return;
        inner = inner.slice(0, comma);
      }
      if (head === 'span') {
        // Only read-only views can be rebuilt from an owned vector without surprises.
        if (inner[0] === 'const') inner.shift();
        else if (inner.at(-1) === 'const') inner.pop();
        else return;
      }
      if (inner.includes('&') || inner.includes('const') || inner.includes('*')) return;
      const of = this.value(inner);
      if (!of || of.k === 'cstr' || (of.k === 'string' && of.view) || (of.k === 'vector' && of.span))
        return;
      // std::vector<bool> hands out proxies, not references.
      if (head !== 'array' && of.k === 'scalar' && of.element === 'bool') return;
      return head === 'array'
        ? { k: 'array', of, n: size!, std: true }
        : { k: 'vector', of, span: head === 'span' };
    }
    if (library && base.length === 1 && (head === 'string' || head === 'string_view'))
      return { k: 'string', view: head === 'string_view' };
    const text = base.join(' ');
    const element = SIGNED.test(text)
      ? 'int'
      : UNSIGNED.test(text)
        ? 'uint'
        : /^(?:float|double)$/.test(text)
          ? 'float'
          : /^(?:bool|_Bool)$/.test(text)
            ? 'bool'
            : undefined;
    if (element)
      return {
        k: 'scalar',
        element,
        storage: standard ? `std::${text}` : text,
        wide: /long|64|size_t|ptrdiff_t/.test(text),
      };
    if (standard) return;
    if (base.length === 1 && IDENTIFIER.test(head)) return this.named(head);
    if (base.length === 2 && /^(?:struct|enum|class)$/.test(head) && IDENTIFIER.test(next ?? ''))
      return this.named(`${head === 'class' ? 'struct' : head} ${next}`);
  }

  /** A parameter or result type as spelled. */
  classify(words: string[]): Omit<Parameter, 'shape'> | undefined {
    const base = [...words];
    const reference = base.at(-1) === '&';
    if (reference) base.pop();
    if (reference && !this.cpp) return;
    if (base.includes('*')) {
      if (reference) return;
      if (/^(?:const char|char const) \*(?: const)?$/.test(base.join(' ')))
        return { type: { k: 'cstr' }, pass: 'value', mutable: false };
      if (base.at(-1) === 'const') base.pop();
      if (base.pop() !== '*' || base.includes('*')) return;
      const constant = base[0] === 'const' || base.at(-1) === 'const';
      const type = this.value(base.filter((word) => word !== 'const'));
      // Text behind a pointer is a C string or bytes with a length: not told apart here.
      if (!type || /^(?:char|signed char)$/.test(type.k === 'scalar' ? type.storage : '')) return;
      if (type.k === 'string' && type.view) return;
      return { type, pass: 'pointer', mutable: !constant };
    }
    let constant = true;
    if (base[0] === 'const') base.shift();
    else if (base.at(-1) === 'const') base.pop();
    else constant = false;
    const type = this.value(base);
    if (!type) return;
    const mutable = reference && !constant;
    const view = (type.k === 'string' && type.view) || (type.k === 'vector' && type.span);
    if (view && mutable) return;
    return { type, pass: reference ? 'ref' : 'value', mutable };
  }
}

export function shapeOf(type: Type): Shape {
  const item = (of: Type): Shape =>
    of.k === 'scalar' && of.element === 'int'
      ? 'ints'
      : of.k === 'scalar' && of.element === 'uint'
        ? 'uints'
        : of.k === 'string'
          ? 'strings'
          : 'json';
  switch (type.k) {
    case 'scalar':
      return type.element;
    case 'enum':
      return 'int';
    case 'cstr':
    case 'string':
      return 'string';
    case 'vector':
    case 'array':
      return item(type.of);
    case 'struct':
      return 'json';
  }
}

// Parameter names are optional: try the whole spelling as a type first.
function parameter(words: string[], types: Types) {
  const equals = words.indexOf('=');
  let type = equals < 0 ? words : words.slice(0, equals);
  let kind = types.classify(type);
  let name: string | undefined;
  const last = type.at(-1) ?? '';
  // A trailing type keyword is never a name: `long double` must not read as `long`.
  if (!kind && IDENTIFIER.test(last) && !KEYWORD.test(last)) {
    kind = types.classify(type.slice(0, -1));
    if (kind) {
      type = type.slice(0, -1);
      name = last;
    }
  }
  return { kind, name, type: type.join(' '), defaulted: equals >= 0 };
}

function header(tokens: Token[]) {
  const words = tokens.map((token) => token.text);
  let at = 0;
  while (words[at] === '[' && words[at + 1] === '[') {
    const close = words.indexOf(']', at + 2);
    if (close < 0) return;
    at = close + 2;
  }
  const suffix = words.at(-1) === 'noexcept' ? ' noexcept' : '';
  const last = words.length - (suffix ? 2 : 1);
  if (words[last] !== ')') return;
  let open = last;
  for (let depth = 0; open >= 0; open--) {
    if (words[open] === ')') depth++;
    else if (words[open] === '(' && --depth === 0) break;
  }
  const specifiers: string[] = [];
  while (SPECIFIERS.has(words[at] ?? '')) specifiers.push(words[at++]!);
  const name = tokens[open - 1];
  const result = words.slice(at, open - 1);
  if (!name || !IDENTIFIER.test(name.text) || !result.length || result.includes('=')) return;
  const parameters: string[][] = [[]];
  let nested = 0;
  for (const word of words.slice(open + 1, last)) {
    if (/^[<([{]$/.test(word)) nested++;
    else if (/^[>)\]}]$/.test(word)) nested--;
    if (word === ',' && !nested) parameters.push([]);
    else parameters.at(-1)!.push(word);
  }
  const inside = words.slice(open + 1, last).join(' ');
  const empty = inside === '' || inside === 'void';
  return { name, specifiers, result, suffix, parameters: empty ? [] : parameters };
}

// Types a signature may name: the file's own, then those of the headers it
// includes by a relative path.
function knownTypes(
  tokens: Token[],
  includes: string[],
  cpp: boolean,
  file: string,
  root: string | undefined,
): Map<string, Raw> {
  const found = new Map<string, Raw>();
  collectTypes(tokens, cpp, found);
  if (root === undefined) return found;
  const base = resolve(root);
  const seen = new Set<string>([resolve(base, file)]);
  const queue = includes.map((name) => ({ name, from: dirname(file), depth: 1 }));
  for (let at = 0; at < queue.length && seen.size <= 40; at++) {
    const { name, from, depth } = queue[at]!;
    const relative = join(from, name);
    const path = resolve(base, relative);
    if (seen.has(path) || !path.startsWith(base + sep)) continue;
    seen.add(path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 2_000_000) continue;
    const lexed = lex(readFileSync(path, 'utf8'));
    if (!lexed) continue;
    collectTypes(lexed.tokens, cpp, found);
    if (depth < 3)
      for (const next of lexed.includes)
        queue.push({ name: next, from: dirname(relative), depth: depth + 1 });
  }
  return found;
}

export function definitions(text: string, file: string, root?: string): Definition[] {
  const objc = /\.mm?$/.test(file);
  const cpp = /\.(?:cpp|cc|cxx|cu|mm)$/i.test(file);
  if (!cpp && !objc && !file.endsWith('.c')) return [];
  const lexed = lex(text);
  if (!lexed) return [];
  const { tokens, macros, includes } = lexed;

  const closing = new Map<number, number>();
  const braces: number[] = [];
  const using = new Set<string>();
  for (const [index, token] of tokens.entries()) {
    if (token.text === '{') braces.push(index);
    else if (token.text === '}') {
      const open = braces.pop();
      if (open === undefined) return [];
      closing.set(open, index);
    } else if (token.text === 'using') {
      const [a, b, c] = tokens.slice(index + 1, index + 4).map((item) => item.text);
      if (a === 'namespace' && b === 'std') using.add('*');
      else if (a === 'std' && b === '::' && c) using.add(c);
    }
  }
  if (braces.length) return [];
  const imported: Imported = (name) => using.has('*') || using.has(name);
  const types = new Types(knownTypes(tokens, includes, cpp, file, root), cpp, imported);

  const seen = new Map<string, { bodies: number; types: Set<string> }>();
  const found: Definition[] = [];
  const scopes: Token[] = []; // namespaces and extern "C" blocks
  let from = 0;
  for (let index = 0; index < tokens.length; index++) {
    const mark = tokens[index]!.text;
    // Objective-C and Objective-C++ may also declare plain free functions.
    // Treat class and protocol bodies as opaque. An Objective-C message
    // requires an instance and dispatch context that a C wrapper lacks.
    if (
      objc &&
      mark === '@' &&
      /^(?:implementation|interface|protocol)$/.test(tokens[index + 1]?.text ?? '')
    ) {
      while (index < tokens.length && !(tokens[index]!.text === '@' && tokens[index + 1]?.text === 'end'))
        index++;
      if (index === tokens.length) return [];
      from = ++index + 1;
      continue;
    }
    if (mark !== ';' && mark !== '{' && mark !== '}') continue;
    const head = tokens.slice(from, index);
    from = index + 1;
    if (mark === '}') {
      scopes.pop();
      continue;
    }
    const spelled = head.map((token) => token.text).join(' ');
    if (mark === '{' && /^(?:(?:inline )?namespace\b|extern "C"$)/.test(spelled)) {
      scopes.push(head[0]!);
      continue;
    }
    const close = mark === '{' ? closing.get(index)! : undefined;
    if (close !== undefined) {
      index = close;
      from = close + 1;
    }
    const parsed = header(head);
    if (!parsed) continue;
    const { name, specifiers, result, suffix } = parsed;
    const parameters = parsed.parameters.map((words) => parameter(words, types));
    const written = parameters.map((item) => item.type);
    const entry = seen.get(name.text) ?? { bodies: 0, types: new Set<string>() };
    entry.types.add(written.join(','));
    if (close !== undefined) entry.bodies++;
    seen.set(name.text, entry);
    if (close === undefined || name.text === 'main' || macros.has(name.text)) continue;

    const nothing = result.join(' ') === 'void';
    const returned = nothing ? undefined : types.classify(result);
    const value = returned?.type;
    if (!nothing && (!returned || returned.pass !== 'value' || !value || value.k === 'cstr')) continue;
    if (value && ((value.k === 'string' && value.view) || (value.k === 'vector' && value.span))) continue;
    if (parameters.some((item) => !item.kind || item.defaulted)) continue;
    const kinds: Parameter[] = parameters.map((item) => ({
      ...item.kind!,
      shape: shapeOf(item.kind!.type),
    }));
    if ([...head, tokens[close]!, ...scopes].some((token) => token.conditional)) continue;
    // C99 inline without static has no external definition once renamed.
    if (!cpp && /inline/.test(specifiers.join(' ')) && !specifiers.includes('static')) continue;
    const integer = (k: Parameter) =>
      k.pass === 'value' &&
      k.type.k === 'scalar' &&
      (k.type.element === 'int' || k.type.element === 'uint');
    // A pointer next to an integer is usually a buffer and its length, not a C string.
    if (kinds.some((k) => k.type.k === 'cstr') && kinds.some(integer)) continue;
    // A pointer is a buffer when the integer right after it (or after the pointers
    // that follow it), or right before it, reads as a length.
    const lengths = kinds.filter(integer).length;
    const fits = (position: number) =>
      position >= 0 &&
      position < kinds.length &&
      integer(kinds[position]!) &&
      (LENGTH.test(parameters[position]!.name ?? '') || lengths === 1);
    // Pointers side by side share one length only when they hold the same scalar:
    // `const float *a, const float *b, size_t n`.
    const twin = (at: number, other: number) => {
      const a = kinds[at]!;
      const b = kinds[other];
      return (
        b !== undefined &&
        b.pass !== 'value' &&
        b.pass !== 'ref' &&
        a.type.k === 'scalar' &&
        b.type.k === 'scalar' &&
        a.type.storage === b.type.storage
      );
    };
    const pointers = kinds.flatMap((k, at) => (k.pass === 'pointer' ? [at] : []));
    const claimed = new Set<number>();
    const bind = (at: number, count: number) => {
      const k = kinds[at]!;
      k.pass = 'buffer';
      k.count = count;
      k.shape = shapeOf({ k: 'vector', of: k.type, span: false });
    };
    for (const at of pointers) {
      let after = at + 1;
      while (twin(at, after)) after++;
      if (!fits(after)) continue;
      claimed.add(after);
      bind(at, after);
    }
    // A length written before its buffer, unless a buffer in front of it already took it.
    let usable = true;
    for (const at of pointers) {
      const k = kinds[at]!;
      if (k.pass !== 'pointer') continue;
      let before = at - 1;
      while (twin(at, before)) before--;
      if (fits(before) && !claimed.has(before)) bind(at, before);
      else if (k.type.k !== 'struct' && !k.mutable) usable = false; // one read-only scalar: nothing to tell it from an array
    }
    if (!usable) continue;
    // A void function is only observable through what it writes to its arguments.
    if (nothing && !kinds.some((k) => k.mutable)) continue;

    const names = written.map((type, position) => `${type} fa_a${position}`).join(', ');
    found.push({
      binding: {
        name: name.text,
        line: name.line,
        parameters: kinds.map((kind) => kind.shape),
        signature: `${result.join('')}${name.text}(${written.join(',')})${suffix}`.replace(/\s+/g, ''),
      },
      cpp,
      declaration: [...specifiers, ...result, `${name.text}(${names})${suffix}`].join(' '),
      parameters: kinds,
      result: value,
      preludeAt: (scopes[0] ?? head[0]!).start,
      start: head[0]!.start,
      nameAt: name.start,
      end: tokens[close]!.start + 1,
    });
  }
  return found.filter(({ binding }) => {
    const entry = seen.get(binding.name)!;
    return entry.bodies === 1 && entry.types.size === 1;
  });
}
