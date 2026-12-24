import type { Adapter, Binding, ProbeMode, Shape } from './types.js';

// A deliberately small reading of Swift: synchronous, non-generic functions at file scope and
// methods of the structs, classes and enums the file declares. Values of those types are written
// field by field and built again through their own initializer. Anything doubtful is left alone.

type Scalar = 'int' | 'uint' | 'float' | 'bool' | 'string';
type Type =
  | { kind: Scalar; name: string }
  | { kind: 'array'; item: Type }
  | { kind: 'optional'; item: Type }
  | { kind: 'set'; item: Type }
  | { kind: 'dict'; key: string; item: Type }
  | { kind: 'named'; name: string };
type Parameter = { name: string; label: string; type: Type; inout: boolean };
type Field = { name: string; type: Type; constant: boolean; preset: boolean };
/** A type of the file the probe can write and build: its stored fields and the initializer to call. */
type Model =
  | { kind: 'enum'; name: string; cases: string[]; open: number; close: number }
  | {
      kind: 'struct' | 'class';
      name: string;
      fields: Field[];
      make: string[];
      open: number;
      close: number;
    };
type Found = Binding & {
  params: Parameter[];
  result: Type | undefined;
  open: number;
  close: number;
  owner?: Model;
  instance: boolean;
  mutating: boolean;
  models: Map<string, Model>;
};

const SCALARS: Record<string, Scalar> = { Double: 'float', Float: 'float', Bool: 'bool', String: 'string' };
for (const bits of ['', '8', '16', '32', '64']) {
  SCALARS[`Int${bits}`] = 'int';
  SCALARS[`UInt${bits}`] = 'uint';
}
// Notably absent: @inlinable, which may not reference the private probe.
const ATTRIBUTES = new Set(['MainActor', 'Sendable', 'available', 'discardableResult', 'inline']);
const PREFIX =
  /(?:@([A-Za-z_]\w*)(?:\([^()]*\))?|(?<![\w.`])(?:public|private|fileprivate|internal|package|nonisolated))$/;
const IDENT = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const HEAD = new RegExp(String.raw`func\s+(${IDENT})\s*\(`, 'uy');
const PARAMETER = new RegExp(
  String.raw`^\s*(?:(${IDENT})\s+)?(${IDENT})\s*:\s*(inout\s+)?([^]+?)\s*$`,
  'u',
);
const TOKEN = /[{}()[\]]|#(?:if|elseif|else|endif)\b|(?<![\p{L}\p{N}_`.])func(?![\p{L}\p{N}_`])/gu;
const QUOTE = /(#*)("""|")/y;
const EXTENDED_REGEX = /(#+)\//y;

/** End of the comment at `at`, -1 when unterminated, undefined when there is none. */
function comment(text: string, at: number): number | undefined {
  if (text.startsWith('//', at)) {
    const end = text.indexOf('\n', at);
    return end < 0 ? text.length : end;
  }
  if (!text.startsWith('/*', at)) return;
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text.startsWith('/*', i)) {
      depth++;
      i++;
    } else if (text.startsWith('*/', i)) {
      i++;
      if (!--depth) return i + 1;
    }
  }
  return -1;
}

/** Same convention, for plain, multiline and raw string literals. */
function literal(text: string, at: number): number | undefined {
  QUOTE.lastIndex = at;
  const match = QUOTE.exec(text);
  if (!match) return;
  const escape = '\\' + match[1];
  const end = match[2]! + match[1];
  for (let i = at + match[0].length; i < text.length;) {
    if (text.startsWith(escape, i)) {
      i += escape.length;
      i = text[i] === '(' ? interpolation(text, i) : i + 1;
      if (i < 0) return -1;
    } else if (text.startsWith(end, i)) return i + end.length;
    else if (match[2] === '"' && text[i] === '\n') return -1;
    else i++;
  }
  return -1;
}

function interpolation(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length;) {
    const end = comment(text, i) ?? literal(text, i);
    if (end !== undefined) {
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && !--depth) return i + 1;
    i++;
  }
  return -1;
}

// Swift 6 reads /.../ as a literal where an expression may start, so its braces
// must not count. An unbalanced ")" means an operator, as in reduce(1, /).
function regex(text: string, at: number, code: string[]): number | undefined {
  EXTENDED_REGEX.lastIndex = at;
  const hashes = EXTENDED_REGEX.exec(text);
  if (hashes) {
    const end = text.indexOf('/' + hashes[1], at + hashes[0].length);
    return end < 0 ? -1 : end + 1 + hashes[1]!.length;
  }
  if (text[at] !== '/' || /\s/.test(text[at + 1] ?? ' ')) return;
  const before = code
    .slice(Math.max(0, at - 80), at)
    .join('')
    .trimEnd();
  if (before && !/(?:[=(,[{}:;!&|?+\-*%<>^~]|\b(?:return|in|case|try|await))$/.test(before)) return;
  let depth = 0;
  for (let i = at + 1; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth < 0) return;
    else if (text[i] === '/') return /\s/.test(text[i - 1]!) ? undefined : i + 1;
  }
}

/** Blank comments (both views) and literals (`code` only), keeping every offset. */
function mask(text: string): { code: string; plain: string } | undefined {
  const code = text.split('');
  const plain = text.split('');
  const blank = (view: string[], from: number, to: number) => {
    for (let i = from; i < to; i++) if (view[i] !== '\n' && view[i] !== '\r') view[i] = ' ';
  };
  for (let i = 0; i < text.length;) {
    const noted = comment(text, i);
    const end = noted ?? literal(text, i) ?? regex(text, i, code);
    if (end === undefined) {
      i++;
      continue;
    }
    if (end < 0) return;
    blank(code, i, end);
    if (noted !== undefined) blank(plain, i, end);
    i = end;
  }
  return { code: code.join(''), plain: plain.join('') };
}

function closing(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if ('([{'.includes(code[i]!)) depth++;
    else if (')]}'.includes(code[i]!) && !--depth) return i;
  }
  return -1;
}

function commaList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < list.length; i++) {
    if ('([{'.includes(list[i]!)) depth++;
    else if (')]}'.includes(list[i]!)) depth--;
    else if (list[i] === ',' && !depth) {
      parts.push(list.slice(last, i));
      last = i + 1;
    }
  }
  parts.push(list.slice(last));
  // Covers both `()` and a trailing comma.
  if (!parts.at(-1)!.trim()) parts.pop();
  return parts;
}

/** `names` are the types the file declares: only those may appear by name. */
function parseType(source: string, names?: ReadonlySet<string>, depth = 0): Type | undefined {
  const text = source.replace(/\s+/g, '');
  if (depth > 4) return;
  const optional = /^(?:(.+)\?|Optional<(.+)>)$/.exec(text);
  if (optional) {
    const item = parseType(optional[1] ?? optional[2]!, names, depth + 1);
    return item && { kind: 'optional', item };
  }
  const set = names && /^Set<(.+)>$/.exec(text);
  if (set) {
    const item = parseType(set[1]!, undefined, depth + 1);
    return item && item.kind !== 'array' && item.kind !== 'optional' && item.kind !== 'bool'
      ? { kind: 'set', item }
      : undefined;
  }
  const inner = /^\[(.+)\]$/.exec(text)?.[1] ?? /^Array<(.+)>$/.exec(text)?.[1];
  if (inner !== undefined) {
    // `[String: Order]`: a colon outside every bracket splits key and value.
    let level = 0;
    for (let i = 0; names && i < inner.length; i++) {
      if ('[(<'.includes(inner[i]!)) level++;
      else if ('])>'.includes(inner[i]!)) level--;
      else if (inner[i] === ':' && !level) {
        const key = inner.slice(0, i);
        const item = parseType(inner.slice(i + 1), names, depth + 1);
        return item && (key === 'String' || key === 'Int') ? { kind: 'dict', key, item } : undefined;
      }
    }
    const item = parseType(inner, names, depth + 1);
    return item && { kind: 'array', item };
  }
  if (names?.has(text)) return { kind: 'named', name: text };
  const kind = Object.hasOwn(SCALARS, text) ? SCALARS[text] : undefined;
  return kind && { kind, name: text };
}

const concrete = (type: Type): boolean =>
  type.kind === 'array' ? concrete(type.item) : type.kind !== 'optional';

const spell = (type: Type): string =>
  type.kind === 'array'
    ? `[${spell(type.item)}]`
    : type.kind === 'optional'
      ? `${spell(type.item)}?`
      : type.kind === 'set'
        ? `Set<${spell(type.item)}>`
        : type.kind === 'dict'
          ? `[${type.key}: ${spell(type.item)}]`
          : type.name;

/** True when the value is read from JSON exactly as it is used: no type of the file, no set. */
const plainType = (type: Type): boolean =>
  type.kind === 'named' || type.kind === 'set'
    ? false
    : type.kind === 'array' || type.kind === 'optional' || type.kind === 'dict'
      ? plainType(type.item)
      : true;

function shape(type: Type): Shape {
  if (type.kind === 'optional' || type.kind === 'named' || type.kind === 'set' || type.kind === 'dict')
    return 'json';
  if (type.kind !== 'array') return type.kind;
  const item = type.item.kind;
  if (item === 'int') return 'ints';
  if (item === 'uint') return 'uints';
  return item === 'string' ? 'strings' : 'json';
}

const WORD = '(?<![\\p{L}\\p{N}_`.])';
const ACCESS = new Set([
  ...['private', 'fileprivate', 'internal', 'public', 'package'].flatMap((word) => [word, word + '(set)']),
  'final',
]);

/** The words between the start of a statement and `at`: `private static` before `var`. */
function modifiers(code: string, at: number): string[] {
  let start = at;
  while (start > 0 && !'\n;{}'.includes(code[start - 1]!)) start--;
  return code.slice(start, at).trim().split(/\s+/).filter(Boolean);
}

/** Reads `: Type = value` after a property name. `end` is where the statement stops. */
function binding(code: string, at: number) {
  let i = at;
  let level = 0;
  let type: string | undefined;
  let value: string | undefined;
  let mark = -1;
  for (; i < code.length; i++) {
    const c = code[i]!;
    if (!level && (c === '\n' || c === ';')) break;
    if (!level && value === undefined && (c === '{' || c === ',')) break;
    if ('([{<'.includes(c) && !(c === '<' && value !== undefined)) level++;
    else if (')]}>'.includes(c) && !(c === '>' && (value !== undefined || code[i - 1] === '-'))) level--;
    else if (c === ':' && !level && mark < 0 && value === undefined) mark = i + 1;
    else if (c === '=' && !level && value === undefined && code[i + 1] !== '=') {
      if (mark >= 0) type = code.slice(mark, i);
      value = '';
      mark = i + 1;
    }
    if (level < 0) break;
  }
  if (value !== undefined) value = code.slice(mark, i);
  else if (mark >= 0) type = code.slice(mark, i);
  return { type: type?.trim(), value, stop: code[i] };
}

/**
 * The structs, classes and enums declared at file scope that can be written as data and built
 * again. `depth[i]` is how many braces are open at `i`.
 */
function models(code: string, plain: string, depth: Int32Array): Map<string, Model> {
  const found = new Map<string, Model>();
  if (/#(?:if|elseif|else|endif)\b/.test(code)) return found;
  const heads = [
    ...code.matchAll(
      new RegExp(
        `${WORD}(class|struct|enum|actor|protocol|extension)\\s+(${IDENT})\\s*([^{;\\n]*)\\{`,
        'gu',
      ),
    ),
  ].filter((m) => depth[m.index] === 0 && !['func', 'var', 'let', 'subscript'].includes(m[2]!));
  const counts = new Map<string, number>();
  for (const m of heads) if (m[1] !== 'extension') counts.set(m[2]!, (counts.get(m[2]!) ?? 0) + 1);
  const classes = new Set(heads.filter((m) => m[1] === 'class').map((m) => m[2]!));
  const names = new Set(heads.filter((m) => ['class', 'struct', 'enum'].includes(m[1]!)).map((m) => m[2]!));
  const at = (pattern: string, from: number, to: number) =>
    [...code.slice(from, to).matchAll(new RegExp(pattern, 'gu'))]
      .map((m) => ({ m, index: from + m.index }))
      .filter(({ index }) => depth[index] === 1);

  for (const head of heads) {
    const [, kind, name, tail] = head as unknown as [string, string, string, string];
    const open = head.index + head[0].length - 1;
    const close = closing(code, open);
    if (!['class', 'struct', 'enum'].includes(kind) || counts.get(name) !== 1 || close < 0) continue;
    if (/[<>]|\bwhere\b/.test(tail) || SCALARS[name] || name.startsWith('__')) continue;
    const parents = tail
      .replace(/^\s*:/, '')
      .split(',')
      .map((part) => part.trim());
    // A subclass keeps state the probe cannot see from the type it is declared as.
    if (kind === 'class' && parents.some((parent) => classes.has(parent))) continue;
    if (modifiers(code, head.index).some((word) => !ACCESS.has(word) && word !== 'indirect')) continue;

    if (kind === 'enum') {
      const cases = at(`${WORD}case\\s+([^\\n;]+)`, open, close);
      const list = cases.flatMap(({ m }) => commaList(m[1]!).map((part) => part.split('=')[0]!.trim()));
      const simple = list.length > 0 && list.every((part) => new RegExp(`^${IDENT}$`, 'u').test(part));
      if (simple && !modifiers(code, head.index).includes('indirect'))
        found.set(name, { kind: 'enum', name, cases: list, open, close });
      continue;
    }

    const fields: Field[] = [];
    let ok = at(`${WORD}(?:let|var)\\s*\\(`, open, close).length === 0;
    for (const { m, index } of at(`${WORD}(let|var)\\s+(${IDENT})`, open, close)) {
      const words = modifiers(code, index);
      if (words.includes('static') || words.includes('class')) continue;
      const { type, value, stop } = binding(code, index + m[0].length);
      // A property with a body and no value is computed: it holds nothing.
      const start = index + m[0].length;
      const braced = /^[^{]*\{\s*(\w+)/.exec(code.slice(start, start + 400))?.[1];
      // `didSet` and `willSet` watch a stored value: that one the probe leaves alone.
      const watched = braced === 'didSet' || braced === 'willSet';
      if (stop === '{' && value === undefined && type !== undefined && m[1] === 'var' && !watched) continue;
      const written =
        value === undefined ? undefined : plain.slice(start).slice(plain.slice(start).indexOf('=') + 1);
      const literal = written?.trimStart() ?? '';
      const guessed = /^-?\d[\d_]*\s*(?:\n|;|$)/.test(literal)
        ? 'Int'
        : /^-?\d[\d_]*\.\d[\d_]*\s*(?:\n|;|$)/.test(literal)
          ? 'Double'
          : /^(?:true|false)\s*(?:\n|;|$)/.test(literal)
            ? 'Bool'
            : /^"(?!"")/.test(literal)
              ? 'String'
              : // `Level.low`: a case of an enum of the file.
                [...names].find((name) =>
                  new RegExp(`^${name}\\.${IDENT}\\s*(?:\\n|;|$)`, 'u').test(literal),
                );
      const parsed = parseType(type ?? guessed ?? '', names);
      if (
        words.some((word) => !ACCESS.has(word)) ||
        stop === ',' ||
        stop === '{' ||
        !parsed ||
        value?.includes('{')
      ) {
        ok = false;
        break;
      }
      fields.push({ name: m[2]!, type: parsed, constant: m[1] === 'let', preset: value !== undefined });
    }
    if (!ok || new Set(fields.map((f) => f.name)).size !== fields.length) continue;

    // An initializer whose every argument fills the field of the same name can build the value.
    const inits = at(`${WORD}init\\s*([?!]?)\\s*(<)?\\s*\\(`, open, close);
    let make: string[] | undefined;
    for (const { m, index } of inits) {
      const paren = index + m[0].length - 1;
      const end = closing(code, paren);
      const body = code.indexOf('{', end + 1);
      if (m[1] || m[2] || end < 0 || body < 0 || code.slice(end + 1, body).trim()) continue;
      if (modifiers(code, index).some((word) => !ACCESS.has(word) && word !== 'required')) continue;
      const labels: string[] = [];
      const fits = commaList(code.slice(paren + 1, end)).every((part) => {
        const match = PARAMETER.exec(part);
        const field = match && fields.find((f) => f.name === (match[1] ?? match[2]));
        if (
          !match ||
          !field ||
          match[3] ||
          match[4]!.replace(/\s+/g, '') !== spell(field.type).replace(/\s+/g, '')
        )
          return false;
        labels.push(field.name);
        return !(field.constant && field.preset);
      });
      if (fits && labels.length >= (make?.length ?? 0)) make = labels;
    }
    if (!inits.length) {
      // A struct without one gets the memberwise initializer, a class only `init()`.
      const settable = fields.filter((f) => !(f.constant && f.preset));
      make =
        kind === 'struct' ? settable.map((f) => f.name) : settable.every((f) => f.preset) ? [] : undefined;
    }
    const built = make;
    if (!built || fields.some((f) => f.constant && !f.preset && !built.includes(f.name))) continue;
    found.set(name, { kind: kind as 'struct' | 'class', name, fields, make: built, open, close });
  }

  // A type that holds one the probe cannot write cannot be written either.
  const mentions = (type: Type): string[] =>
    type.kind === 'named' ? [type.name] : 'item' in type ? mentions(type.item) : [];
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, model] of found) {
      if (model.kind === 'enum') continue;
      if (model.fields.some((f) => mentions(f.type).some((other) => !found.has(other)))) {
        found.delete(name);
        changed = true;
      }
    }
  }
  return found;
}

/** Accept only the attributes and modifiers known to be compatible with wrapping. */
function allowedPrefix(code: string, at: number): boolean {
  for (let end = at; ;) {
    const head = code.slice(0, end).trimEnd();
    const match = PREFIX.exec(head.slice(-200));
    if (!match) return !head || /[;}]$/.test(head) || code.slice(head.length, end).includes('\n');
    if (match[1] && !ATTRIBUTES.has(match[1])) return false;
    end = head.length - match[0].length;
  }
}

function declaration(
  code: string,
  plain: string,
  at: number,
  known: Map<string, Model>,
  owner?: Model,
): Found | undefined {
  HEAD.lastIndex = at;
  const head = HEAD.exec(code);
  // `mutating` and `static` say how the method meets its value: they are read here, not refused.
  let first = at;
  const words: string[] = [];
  for (let m; owner && (m = /(mutating|nonmutating|static|final)\s+$/.exec(code.slice(0, first)));) {
    words.push(m[1]!);
    first -= m[0].length;
  }
  if (!head || !allowedPrefix(code, first)) return;
  const names = new Set(known.keys());
  const instance = !!owner && !words.includes('static');
  const mutating = words.includes('mutating');
  const paren = at + head[0].length - 1;
  const end = closing(code, paren);
  const open = code.indexOf('{', end + 1);
  if (end < 0 || open < 0) return;
  // Anything besides an arrow and a type (async, throws, where) disqualifies.
  const arrow = /^\s*(?:->([^]*))?$/.exec(code.slice(end + 1, open));
  if (!arrow) return;
  const returned = arrow[1]?.trim();
  const isVoid = returned === undefined || returned === 'Void' || returned === '()';
  const result = isVoid ? undefined : parseType(returned!, names);
  if (!isVoid && (!result || !concrete(result.kind === 'optional' ? result.item : result))) return;
  const params: Parameter[] = [];
  for (const part of commaList(code.slice(paren + 1, end))) {
    // Default values stay on the outer declaration, so they are not read here.
    const match = PARAMETER.exec(part.split('=')[0]!);
    const type = match && parseType(match[4]!, names);
    if (!match || !type || !concrete(type) || match[2] === '_') return;
    params.push({ name: match[2]!, label: match[1] ?? match[2]!, type, inout: !!match[3] });
  }
  // A method can change the value it is called on: that is something to compare.
  const changes = instance && (mutating || owner?.kind === 'class');
  // Without a result, an inout argument or a changed value there is nothing to compare.
  if (!instance && !params.length) return;
  if (isVoid && !params.some((p) => p.inout) && !changes) return;
  const close = closing(code, open);
  // #function would report the name of the wrapped copy.
  if (close < 0 || /#function\b/.test(code.slice(open, close))) return;
  return {
    name: head[1]!,
    line: code.slice(0, at).split('\n').length,
    parameters: [...(instance ? (['json'] as Shape[]) : []), ...params.map((p) => shape(p.type))],
    signature: (owner ? owner.name + '.' : '') + plain.slice(first, open).replace(/\s+/g, ''),
    params,
    result,
    open,
    close,
    owner,
    instance,
    mutating,
    models: known,
  };
}

function scan(text: string, file: string): Found[] {
  if (!file.endsWith('.swift') || /(^|[\\/])Package(@swift-[\d.]+)?\.swift$/.test(file)) return [];
  if (/__fa_|__FA/.test(text)) return [];
  const masked = mask(text);
  if (!masked) return [];
  const { code, plain } = masked;
  const starts: number[] = [];
  const inner: number[] = [];
  const conditions: number[] = [];
  const depth = new Int32Array(code.length + 1);
  let braces = 0;
  let groups = 0;
  let last = 0;
  for (const match of code.matchAll(TOKEN)) {
    const token = match[0];
    depth.fill(braces, last, match.index + 1);
    last = match.index + 1;
    if (braces === 1 && !groups && !conditions.length && token.endsWith('func')) inner.push(match.index);
    if (token === '{') braces++;
    else if (token === '}') braces--;
    else if (token === '(' || token === '[') groups++;
    else if (token === ')' || token === ']') groups--;
    else if (token === '#if') conditions.push(braces);
    else if (token.startsWith('#')) {
      if (conditions.at(-1) !== braces) return [];
      if (token === '#endif') conditions.pop();
    } else if (!braces && !groups && !conditions.length) starts.push(match.index);
    if (braces < 0 || groups < 0) return [];
  }
  if (braces || groups || conditions.length) return [];
  depth.fill(0, last);
  const known = models(code, plain, depth);
  const free = starts.flatMap((at) => declaration(code, plain, at, known) ?? []);
  // Methods of the types the probe can build. Two of one name in a type are left alone.
  const methods = inner.flatMap((at) => {
    const owner = [...known.values()].find((model) => model.open < at && at < model.close);
    return (owner && declaration(code, plain, at, known, owner)) ?? [];
  });
  const count = new Map<string, number>();
  for (const at of inner) {
    HEAD.lastIndex = at;
    const name = HEAD.exec(code)?.[1];
    const owner = [...known.values()].find((model) => model.open < at && at < model.close);
    if (name && owner) count.set(owner.name + '.' + name, (count.get(owner.name + '.' + name) ?? 0) + 1);
  }
  return [...free, ...methods.filter((m) => count.get(m.owner!.name + '.' + m.name) === 1)].sort(
    (a, b) => a.open - b.open,
  );
}

/** A Swift expression producing JSON text, or nil when the value cannot be sent. */
function encode(type: Type, value: string, wide: boolean | 'wide', depth = 0): string {
  const item = `__fa_e${depth}`;
  if (type.kind === 'array')
    return `__FAProbe.list(${value}, ${wide}) { ${item} in ${encode(type.item, item, wide, depth + 1)} }`;
  if (type.kind === 'optional')
    return `__FAProbe.maybe(${value}) { ${item} in ${encode(type.item, item, wide, depth + 1)} }`;
  if (type.kind === 'set')
    return `__FAProbe.list(${value}.sorted(), ${wide}) { ${item} in ${encode(type.item, item, wide, depth + 1)} }`;
  if (type.kind === 'dict')
    return `__FAProbe.dict(${value}, ${wide}) { ${item} in ${encode(type.item, item, wide, depth + 1)} }`;
  if (type.kind === 'named') return `${value}.__fa_json(${wide})`;
  if (type.kind === 'bool') return `__FAProbe.flag(${value})`;
  const helper = type.kind === 'string' ? 'text' : type.kind === 'float' ? 'real' : 'integer';
  return `__FAProbe.${helper}(${value}, ${wide})`;
}

const call = (params: Parameter[], names = params.map((p) => p.name)) =>
  `__fa_body(${params.map((p, i) => (p.inout ? '&' : '') + names[i]).join(', ')})`;

/** The type a value is read from JSON as, before `convert` makes it the real one. */
const mirror = (type: Type, known: Map<string, Model>): string =>
  type.kind === 'array' || type.kind === 'set'
    ? `[${mirror(type.item, known)}]`
    : type.kind === 'optional'
      ? `${mirror(type.item, known)}?`
      : type.kind === 'dict'
        ? `[${type.key}: ${mirror(type.item, known)}]`
        : type.kind === 'named'
          ? known.get(type.name)!.kind === 'enum'
            ? 'String'
            : `__FA_M_${type.name}`
          : type.name;

/** A Swift expression that turns what was read into the value the program uses. It may throw. */
function convert(type: Type, value: string, known: Map<string, Model>): string {
  if (plainType(type)) return value;
  const each = (how: string) =>
    `try ${value}.${how} { ${convert((type as { item: Type }).item, '$0', known)} }`;
  if (type.kind === 'array' || type.kind === 'optional') return each('map');
  if (type.kind === 'dict') return each('mapValues');
  if (type.kind === 'set') return `Set(${value})`;
  if (type.kind === 'named') {
    const model = known.get(type.name)!;
    return `try ${type.name}.${model.kind === 'enum' ? '__fa_case' : '__fa_make'}(${value})`;
  }
  return value;
}

/** Everything the probe says about the value a method is called on and its arguments. */
function slots({ params, owner, instance }: Found) {
  const self: Parameter[] =
    instance && owner
      ? [{ name: 'self', label: '_', type: { kind: 'named', name: owner.name }, inout: false }]
      : [];
  return [...self, ...params];
}

const rich = (fn: Found) => slots(fn).some((p) => !plainType(p.type));

function recording(fn: Found): string[] {
  const { params, result, owner, instance, mutating, models: known } = fn;
  const own = call(params);
  const all = slots(fn);
  const before = all.map((p) => encode(p.type, p.name, false));
  // Only inout arguments and the value a method works on can differ afterwards.
  const moves = (p: Parameter, i: number) =>
    p.inout || (instance && i === 0 && (mutating || owner?.kind === 'class'));
  const after = all.map((p, i) => (moves(p, i) ? encode(p.type, p.name, true) : `__fa_args[${i}]`));
  // What is built again from the recorded text must write the same text: otherwise the
  // initializer changed it, and a replay would start from another value.
  const again = all.map((p, i) => encode(p.type, `(${convert(p.type, `__fa_case.a${i}`, known)})`, false));
  const risky = again.some((text) => text.includes('try '));
  const check = rich(fn)
    ? [
        'let __fa_same: Bool = {',
        '    guard let __fa_text = __FAProbe.join(__fa_args),',
        '          let __fa_case = __FAProbe.parse(__FAArgs.self, "[" + __fa_text + "]") else { return false }',
        '    __FAProbe.seen.removeAll()',
        ...(risky
          ? [
              '    do {',
              `        let __fa_again: [String?] = [${again.join(', ')}]`,
              '        return __FAProbe.join(__fa_again) == __fa_text',
              '    } catch { return false }',
            ]
          : [
              `    let __fa_again: [String?] = [${again.join(', ')}]`,
              '    return __FAProbe.join(__fa_again) == __fa_text',
            ]),
        '}()',
        `if !__fa_same { ${result ? `return ${own}` : `${own}; return`} }`,
      ]
    : [];
  return [
    `if !__FAProbe.claim() { ${result ? `return ${own}` : `${own}; return`} }`,
    '__FAProbe.seen.removeAll()',
    `let __fa_args: [String?] = [${before.join(', ')}]`,
    ...check,
    'let __fa_start = DispatchTime.now().uptimeNanoseconds',
    result ? `let __fa_value = ${own}` : own,
    'let __fa_ns = DispatchTime.now().uptimeNanoseconds - __fa_start',
    `let __fa_after: [String?] = [${after.join(', ')}]`,
    `__FAProbe.record(__fa_args, ${result ? encode(result, '__fa_value', true) : '"null"'}, __fa_after, __fa_ns)`,
    ...(result ? ['return __fa_value'] : []),
  ];
}

function replaying(fn: Found): string[] {
  const { params, result, owner, instance, mutating, models: known } = fn;
  const own = call(params);
  const all = slots(fn);
  const names = all.map((_, i) => `__fa_p${i}`);
  const after = all.map((p, i) => encode(p.type, names[i]!, true));
  const changing = (p: Parameter, i: number) => p.inout || (instance && i === 0 && mutating);
  // A method runs on the value that was read, so it is called by name: the probe sees that it
  // already replays and lets the body run.
  const passed = params.map((p, i) => {
    const value = (p.inout ? '&' : '') + names[i + (instance ? 1 : 0)];
    return p.label === '_' ? value : `${p.label}: ${value}`;
  });
  const invoke = owner
    ? `${instance ? '__fa_p0' : owner.name}.${fn.name}(${passed.join(', ')})`
    : call(
        params,
        params.map((_, i) => names[i]!),
      );
  const built = all.map(
    (p, i) =>
      `${changing(p, i) ? 'var' : 'let'} __fa_p${i}: ${spell(p.type)} = ${convert(p.type, `__fa_case.a${i}`, known)}`,
  );
  const risky = built.some((text) => text.includes('try '));
  const pad = risky ? '            ' : '        ';
  return [
    'if __FAProbe.first() {',
    '    for __fa_line in __FAProbe.cases() {',
    '        let __fa_case = __FAProbe.decode(__FAArgs.self, __fa_line)',
    ...(risky ? ['        do {'] : []),
    ...built.map((line) => pad + line),
    `${pad}${result ? 'let __fa_value = ' : ''}${invoke}`,
    `${pad}__FAProbe.respond(${result ? encode(result, '__fa_value', true) : '"null"'}, [${after.join(', ')}])`,
    ...(risky ? ['        } catch { __FAProbe.fail() }'] : []),
    '    }',
    '    __FAProbe.finish()',
    '}',
    result ? `return ${own}` : own,
  ];
}

function argumentsType(fn: Found): string[] {
  const all = slots(fn);
  const known = fn.models;
  return [
    'private struct __FAArgs: Decodable {',
    ...all.map((p, i) => `    let a${i}: ${mirror(p.type, known)}`),
    '    init(from decoder: any Decoder) throws {',
    '        var list = try decoder.unkeyedContainer()',
    ...all.map((p, i) => `        a${i} = try list.decode(${mirror(p.type, known)}.self)`),
    '        if !list.isAtEnd { throw DecodingError.dataCorruptedError(in: list, debugDescription: "extra argument") }',
    '    }',
    '}',
  ];
}

/** For each type of the file a call touches: how to read it, build it and write it. */
function support(fn: Found): string[] {
  const known = fn.models;
  const needed = new Set<string>();
  const visit = (type: Type) => {
    if (type.kind === 'named') {
      if (needed.has(type.name)) return;
      needed.add(type.name);
      const model = known.get(type.name)!;
      if (model.kind !== 'enum') for (const field of model.fields) visit(field.type);
    } else if ('item' in type) visit(type.item);
  };
  for (const p of slots(fn)) visit(p.type);
  if (fn.result) visit(fn.result);
  const out: string[] = [];
  for (const name of needed) {
    const model = known.get(name)!;
    if (model.kind === 'enum') {
      out.push(
        `extension ${name} {`,
        `    fileprivate static func __fa_case(_ name: String) throws -> ${name} {`,
        '        switch name {',
        ...model.cases.map((c) => `        case "${c}": return .${c}`),
        '        default: throw __FAProbe.Bad()',
        '        }',
        '    }',
        '    fileprivate func __fa_json(_ wide: Bool) -> String? {',
        '        switch self {',
        ...model.cases.map((c) => `        case .${c}: return "\\"${c}\\""`),
        '        }',
        '    }',
        '}',
      );
      continue;
    }
    const rest = model.fields.filter((f) => !model.make.includes(f.name) && !f.constant);
    const isClass = model.kind === 'class';
    out.push(
      `private final class __FA_M_${name}: Decodable {`,
      ...model.fields.map((f) => `    let ${f.name}: ${mirror(f.type, known)}`),
      '}',
      `extension ${name} {`,
      `    fileprivate static func __fa_make(_ m: __FA_M_${name}) throws -> ${name} {`,
      `        ${rest.length && !isClass ? 'var' : 'let'} made = ${name}(${model.make.map((label) => `${label}: ${convert(model.fields.find((f) => f.name === label)!.type, `m.${label}`, known)}`).join(', ')})`,
      ...rest.map((f) => `        made.${f.name} = ${convert(f.type, `m.${f.name}`, known)}`),
      '        return made',
      '    }',
      '    fileprivate func __fa_json(_ wide: Bool) -> String? {',
      ...(isClass
        ? [
            `        guard type(of: self) == ${name}.self, __FAProbe.enter(self, wide) else { return nil }`,
            '        defer { __FAProbe.leave() }',
          ]
        : []),
      `        return __FAProbe.object([${model.fields.map((f) => `("${f.name}", ${encode(f.type, f.name, 'wide')})`).join(', ')}])`,
      '    }',
      '}',
    );
  }
  return out;
}

const SHARED = String.raw`    static let lock = NSLock()
    static func fail() -> Never { Foundation.exit(70) }
    static func path(_ key: String) -> String {
        guard let path = ProcessInfo.processInfo.environment[key], !path.isEmpty else { fail() }
        return path
    }
    static func append(_ line: String) {
        let file = path("FAST_ANYTHING_OUTPUT")
        if !FileManager.default.fileExists(atPath: file), !FileManager.default.createFile(atPath: file, contents: nil) { fail() }
        guard let handle = FileHandle(forWritingAtPath: file) else { fail() }
        _ = handle.seekToEndOfFile()
        handle.write(Data(line.utf8))
        handle.closeFile()
    }
    static func join(_ parts: [String?]) -> String? {
        let known = parts.compactMap { $0 }
        return known.count == parts.count ? known.joined(separator: ",") : nil
    }
    static func integer<T: FixedWidthInteger>(_ value: T, _ wide: Bool) -> String? {
        if let small = Int64(exactly: value), small.magnitude <= 9_007_199_254_740_991 { return "\(small)" }
        return wide ? "\"\(value)\"" : nil
    }
    static func real<T: BinaryFloatingPoint>(_ value: T, _ wide: Bool) -> String? {
        if value.isFinite { return "\(value)" }
        return wide ? "\"\(value)\"" : nil
    }
    static func flag(_ value: Bool) -> String? { value ? "true" : "false" }
    static func text(_ value: String, _ wide: Bool) -> String? {
        if !wide && value.utf8.count > 2_097_152 { return nil }
        guard let data = try? JSONEncoder().encode([value]) else { return nil }
        return String(String(decoding: data, as: UTF8.self).dropFirst().dropLast())
    }
    static func list<T>(_ values: [T], _ wide: Bool, _ each: (T) -> String?) -> String? {
        var out = "["
        for value in values {
            guard let item = each(value) else { return nil }
            if out.utf8.count > 1 { out += "," }
            out += item
            if !wide && out.utf8.count > 2_097_152 { return nil }
        }
        return out + "]"
    }
    static func maybe<T>(_ value: T?, _ each: (T) -> String?) -> String? {
        if let value { return each(value) }
        return "null"
    }
    struct Bad: Error {}
    nonisolated(unsafe) static var seen = Set<ObjectIdentifier>()
    nonisolated(unsafe) static var depth = 0
    // One object reached twice in the arguments would come back as two.
    static func enter(_ object: AnyObject, _ wide: Bool) -> Bool {
        if depth > 64 { return false }
        if !wide && !seen.insert(ObjectIdentifier(object)).inserted { return false }
        depth += 1
        return true
    }
    static func leave() { depth -= 1 }
    static func object(_ fields: [(String, String?)]) -> String? {
        var out = "{"
        for (name, value) in fields {
            guard let value, let key = text(name, true) else { return nil }
            if out.utf8.count > 1 { out += "," }
            out += key + ":" + value
        }
        return out + "}"
    }
    static func dict<K: Comparable & Hashable, V>(_ values: [K: V], _ wide: Bool, _ each: (V) -> String?) -> String? {
        var out = "{"
        for key in values.keys.sorted() {
            guard let value = values[key], let item = each(value), let name = text("\(key)", true) else { return nil }
            if out.utf8.count > 1 { out += "," }
            out += name + ":" + item
            if !wide && out.utf8.count > 2_097_152 { return nil }
        }
        return out + "}"
    }
    static func parse<T: Decodable>(_ type: T.Type, _ text: String) -> T? {
        try? JSONDecoder().decode(type, from: Data(text.utf8))
    }`;

// The file itself is the record count, so repeated processes share the limits.
const RECORD = String.raw`    nonisolated(unsafe) static var attempts = 0
    nonisolated(unsafe) static var full = false
    static func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if full || attempts >= 64 { return false }
        attempts += 1
        return true
    }
    static func record(_ args: [String?], _ value: String?, _ after: [String?], _ ns: UInt64) {
        guard let before = join(args), let later = join(after), let value, before.utf8.count <= 2_097_152 else { return }
        let line = "{\"args\":[\(before)],\"value\":\(value),\"after\":[\(later)],\"ns\":\(ns)}\n"
        lock.lock()
        defer { lock.unlock() }
        let old = FileManager.default.contents(atPath: path("FAST_ANYTHING_OUTPUT")) ?? Data()
        if old.split(separator: 10).count >= 16 {
            full = true
        } else if old.count + line.utf8.count <= 8_388_608 {
            append(line)
        }
    }`;

// Recursive calls made while replaying see first() == false and run normally.
const REPLAY = String.raw`    nonisolated(unsafe) static var replayed = false
    static func first() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if replayed { return false }
        replayed = true
        return true
    }
    static func cases() -> [Data] {
        guard let data = FileManager.default.contents(atPath: path("FAST_ANYTHING_INPUT")) else { fail() }
        return data.split(separator: 10).map { Data($0) }
    }
    static func decode<T: Decodable>(_ type: T.Type, _ data: Data) -> T {
        do { return try JSONDecoder().decode(type, from: data) } catch { fail() }
    }
    static func respond(_ value: String?, _ after: [String?]) {
        guard let value, let later = join(after) else { fail() }
        append("{\"value\":\(value),\"after\":[\(later)]}\n")
    }
    static func finish() -> Never { Foundation.exit(0) }`;

function instrument(text: string, file: string, target: Binding, mode: ProbeMode) {
  const matches = scan(text, file).filter(
    (f) => f.name === target.name && f.signature === target.signature,
  );
  const fn = matches.find((f) => f.line === target.line) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!fn) return;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const declared = fn.params.map((p) => `_ ${p.name}: ${p.inout ? 'inout ' : ''}${spell(p.type)}`);
  // The original body moves, unchanged, into a local function of the same types.
  const header = `func __fa_body(${declared.join(', ')})${fn.result ? ` -> ${spell(fn.result)}` : ''} {`;
  const statements = mode === 'record' ? recording(fn) : replaying(fn);
  const wrapper = ['', '}', ...statements.map((line) => '    ' + line), ''];
  // Imports and types work anywhere in a file, including after main.swift code.
  const helpers = [
    '\nimport Foundation\n',
    ...(mode === 'replay' || rich(fn) ? [...argumentsType(fn), ''] : []),
    ...support(fn),
    'private enum __FAProbe {',
    SHARED,
    mode === 'record' ? RECORD : REPLAY,
    '}',
    '',
  ].join('\n');
  const body = text.slice(fn.open + 1, fn.close) + wrapper.join(newline);
  return (
    text.slice(0, fn.open + 1) + header + body + text.slice(fn.close) + helpers.replaceAll('\n', newline)
  );
}

export const swift: Adapter = {
  languages: ['swift'],
  discover: (text, file) =>
    scan(text, file).map(({ name, line, parameters, signature }) => ({
      name,
      line,
      parameters,
      signature,
    })),
  instrument,
};
