import type { Adapter, Binding, ProbeMode, Shape } from './types.js';

type Token = { word: string; start: number; end: number; line: number; top: boolean; pair: number };
type Declaration = { binding: Binding; names: string[]; kinds: string[]; entry: number; isVoid: boolean };

// A "kind" is the exact Groovy type replay has to rebuild. It is finer than Shape.
type Kind = readonly [kind: string, shape: Shape];
const exact: Record<string, Kind> = {
  int: ['int', 'int'],
  Integer: ['int', 'int'],
  long: ['long', 'int'],
  Long: ['long', 'int'],
  boolean: ['bool', 'bool'],
  Boolean: ['bool', 'bool'],
  String: ['string', 'string'],
  'int[]': ['int[]', 'ints'],
  'long[]': ['long[]', 'ints'],
  'String[]': ['string[]', 'strings'],
  'List<Integer>': ['ints', 'ints'],
  'List<Long>': ['longs', 'ints'],
  'List<String>': ['strings', 'strings'],
};
const loose = /^(?:def|Object|(?:List|ArrayList|Map|LinkedHashMap)(?:<[\w.,?<>[\]]*>)?)?$/;
const returnType =
  /^(?:void|boolean|byte|char|short|int|long|float|double|(?:[a-z]\w*\.)*[A-Z]\w*(?:<[\w.,?<>[\]]*>)?)(?:\[\])*$/;
const identifier = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;
const words = (list: string) => new Set(list.split(' '));
const modifiers = words('def public private protected static final synchronized strictfp');
const reserved = words('main run if for while switch catch synchronized new return assert super this');
const builtins = words('String Integer Long Boolean Object List ArrayList Map LinkedHashMap');
// Code that can redirect a method call would make the probe measure something else.
const rewiring = new Set(['metaClass', 'ExpandoMetaClass', 'invokeMethod', 'methodMissing']);
// After these words a slash starts a regular expression rather than dividing.
const beforeRegex = new Set(['return', 'case', 'in', 'assert', 'else', 'throw']);
const operand = (word: string) =>
  /^(?:[)\]}]|\+\+|--|<literal>)$/.test(word) ||
  (/^[\p{ID_Continue}$]/u.test(word) && !beforeRegex.has(word));

// Only declarations are parsed, with offsets into the untouched source. Any
// literal that cannot be delimited with certainty rejects the whole file.
function lex(text: string): Token[] | undefined {
  const pattern = /[\p{ID_Start}_$][\p{ID_Continue}$]*|\d\w*(?:\.\d\w*)?|\+\+|--|./uy;
  let i = text.startsWith('#!') ? text.indexOf('\n') : 0;
  if (i < 0) return [];
  let line = 1,
    newline = text.indexOf('\n');

  function quoted(depth: number): boolean {
    const quote = text[i]!;
    const end = text.startsWith(quote.repeat(3), i) ? quote.repeat(3) : quote;
    for (i += end.length; i < text.length; i++) {
      if (text.startsWith(end, i)) {
        i += end.length;
        return true;
      }
      if (text[i] === '\\') i++;
      else if (end === quote && text[i] === '\n') return false;
      else if (quote === '"' && text.startsWith('${', i)) {
        i += 2;
        if (!scan(depth + 1)) return false;
        i--;
      }
    }
    return false;
  }

  function slashy(): boolean {
    for (i++; i < text.length && !text.startsWith('${', i); i++) {
      if (text[i] === '/') {
        i++;
        return true;
      }
      if (text.startsWith('\\/', i)) i++;
    }
    return false;
  }

  // Scans to the end of the file, or to the brace closing an interpolation.
  function scan(depth: number): Token[] | undefined {
    const tokens: Token[] = [];
    const open: number[] = [];
    if (depth > 8) return;
    while (i < text.length) {
      const start = i;
      if (/\s/.test(text[i]!)) {
        i++;
        continue;
      }
      if (text.startsWith('//', i)) {
        const end = text.indexOf('\n', i);
        i = end < 0 ? text.length : end;
        continue;
      }
      if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) return;
        i = end + 2;
        continue;
      }
      if (text.startsWith('$/', i)) return;
      const previous = tokens.at(-1);
      const grouped = ['(', '['].includes(tokens[open.at(-1) ?? -1]?.word ?? '');
      const divides =
        previous && operand(previous.word) && (grouped || !text.slice(previous.end, start).includes('\n'));
      let word: string;
      if (text[i] === '"' || text[i] === "'") {
        if (!quoted(depth)) return;
        word = '<literal>';
      } else if (text[i] === '/' && !divides) {
        if (!slashy()) return;
        word = '<literal>';
      } else {
        pattern.lastIndex = i;
        word = pattern.exec(text)?.[0] ?? '';
        if (!word) return;
        i += word.length;
      }
      if (depth && word === '}' && !open.length) return tokens;
      while (newline >= 0 && newline < start) {
        line++;
        newline = text.indexOf('\n', newline + 1);
      }
      const token = { word, start, end: i, line, top: !open.length, pair: -1 };
      if (/^[([{]$/.test(word)) open.push(tokens.length);
      else if (/^[)\]}]$/.test(word)) {
        const from = open.pop();
        if (from === undefined || '([{'.indexOf(tokens[from]!.word) !== ')]}'.indexOf(word)) return;
        tokens[from]!.pair = tokens.length;
        token.pair = from;
      }
      tokens.push(token);
      if (tokens.length > 300000) return;
    }
    return depth || open.length ? undefined : tokens;
  }
  return scan(0);
}

function parameters(tokens: string[], method: string) {
  const parts: string[][] = [[]];
  let generic = 0;
  for (const word of tokens) {
    if (word === '<') generic++;
    if (word === '>') generic--;
    if (word === ',' && !generic) parts.push([]);
    else parts.at(-1)!.push(word);
  }
  const result: { name: string; kind: Kind }[] = [];
  for (const part of tokens.length ? parts : []) {
    if (part[0] === 'final') part.shift();
    const name = part.pop();
    // Defaults, varargs and annotations all leave a type that matches nothing.
    const type = part.join('');
    const fallback: Kind | undefined = loose.test(type) ? ['any', 'json'] : undefined;
    const kind = Object.hasOwn(exact, type) ? exact[type] : fallback;
    if (!name || !kind || !identifier.test(name) || reserved.has(name) || name === method) return;
    if (result.some((p) => p.name === name)) return;
    result.push({ name, kind });
  }
  return result;
}

function declarations(text: string): Declaration[] {
  // ASCII unicode escapes are translated before lexing and may hide delimiters.
  if (text.length > 2 * 1024 * 1024 || /__faCalls|\\u+00[0-7][0-9a-f]|\r(?!\n)/i.test(text)) return [];
  const t = lex(text);
  if (!t || t.some((token) => rewiring.has(token.word))) return [];
  const word = (i: number) => t[i]?.word ?? '';
  const slice = (from: number, to: number) => t.slice(from, to).map((token) => token.word);
  const sameLine = (i: number) => i > 0 && !text.slice(t[i - 1]!.end, t[i]!.start).includes('\n');
  const count = new Map<string, number>();
  const found: Declaration[] = [];
  for (let i = 0; i < t.length; i++) {
    const name = word(i);
    if (/^(?:class|interface|enum|trait|record)$/.test(name) && builtins.has(word(i + 1))) return [];
    if (name === 'import') {
      let j = i + 1;
      while (word(j + 1) === '.') j += 2;
      const path = slice(i + 1, j + 1).join('');
      const alias = word(j + 1) === 'as' ? word(j + 2) : word(j);
      if (builtins.has(alias) && !/^java\.(?:lang|util)\./.test(path)) return [];
    }
    // Quoted method names could overload a plain one.
    if (name === 'def' && word(i + 1) === '<literal>' && word(i + 2) === '(') return [];
    if (!t[i]!.top || !identifier.test(name) || word(i + 1) !== '(') continue;
    const close = t[i + 1]!.pair;
    let body = close + 1;
    if (word(body) === 'throws') {
      do body++;
      while (identifier.test(word(body)) || word(body) === '.' || word(body) === ',');
    }
    if (word(body) !== '{' || word(i - 1) === '.') continue;
    // Count unsupported overloads too. Only one declaration may own the name.
    count.set(name, (count.get(name) ?? 0) + 1);
    let start = i;
    while (sameLine(start) && ![';', '}'].includes(word(start - 1))) start--;
    let annotation = start - 1;
    if (word(annotation) === ')') annotation = t[annotation]!.pair - 1;
    while (word(annotation - 1) === '.') annotation -= 2;
    if (word(annotation - 1) === '@') continue;
    const prefix = slice(start, i);
    let skip = 0;
    while (modifiers.has(prefix[skip] ?? '')) skip++;
    const type = prefix.slice(skip).join('');
    if (reserved.has(name) || (type ? !returnType.test(type) : !skip)) continue;
    const params = parameters(slice(i + 2, close), name);
    if (!params) continue;
    const signature = slice(start, body).join(' ');
    found.push({
      binding: { name, line: t[start]!.line, parameters: params.map((p) => p.kind[1]), signature },
      names: params.map((p) => p.name),
      kinds: params.map((p) => p.kind[0]),
      entry: t[body]!.end,
      isVoid: type === 'void',
    });
  }
  return found.filter((d) => count.get(d.binding.name) === 1);
}

// Both probes call the method again by name, so returns, implicit results and
// recursion keep their meaning. The busy flag lets that inner call run the body.
function probe({ binding: { name }, names, kinds, isVoid }: Declaration, mode: ProbeMode) {
  const types = '[' + kinds.map((kind) => "'" + kind + "'").join(', ') + ']';
  const args = names.join(', ');
  return mode === 'record'
    ? `if (__FaCallsProbe.claim()) {
  try {
    def __faCallsArgs = [${args}]
    def __faCallsBefore = __FaCallsProbe.capture(__faCallsArgs, ${types})
    def __faCallsStart = __FaCallsProbe.now()
    def __faCallsValue = ${name}(${args})
    __FaCallsProbe.save(__faCallsBefore, __faCallsValue, __faCallsArgs, __FaCallsProbe.now() - __faCallsStart)
    return${isVoid ? '' : ' __faCallsValue'}
  } finally {
    __FaCallsProbe.busy.set(false)
  }
}`
    : `if (__FaCallsProbe.busy.compareAndSet(false, true)) {
  try {
    for (__faCallsArgs in __FaCallsProbe.cases(${types})) {
      def __faCallsValue = ${name}(${names.map((_, i) => `__faCallsArgs[${i}]`).join(', ')})
      __FaCallsProbe.respond(__faCallsValue, __faCallsArgs)
    }
    __FaCallsProbe.exit(0)
  } catch (java.lang.Throwable __faCallsError) {
    __FaCallsProbe.exit(86)
  }
}`;
}

// Appended to the disposable copy. It uses only the JDK and groovy-json.
const helper = String.raw`class __FaCallsProbe {
  static final java.util.concurrent.atomic.AtomicBoolean busy = new java.util.concurrent.atomic.AtomicBoolean()
  static int records = 0
  static int attempts = 0
  static final long SAFE = 9007199254740991L
  static final int LIMIT = 2097152
  static final java.util.Map TYPES = [
    'int': java.lang.Integer, 'long': java.lang.Long, 'bool': java.lang.Boolean, 'string': java.lang.String,
    'int[]': int[].class, 'long[]': long[].class, 'string[]': java.lang.String[].class,
    'ints': java.util.ArrayList, 'longs': java.util.ArrayList, 'strings': java.util.ArrayList]
  static final java.util.Map ITEMS = [
    'int[]': 'int', 'long[]': 'long', 'string[]': 'string', 'ints': 'int', 'longs': 'long', 'strings': 'string']

  static boolean claim() {
    if (records >= 16 || attempts >= 64 || !busy.compareAndSet(false, true)) return false
    attempts++
    return true
  }
  static long now() { return java.lang.System.nanoTime() }
  static void exit(int status) { java.lang.System.exit(status) }
  static void check(boolean ok) {
    if (!ok) throw new java.lang.IllegalArgumentException()
  }

  // A null kind copies a result. Otherwise decode must rebuild the input exactly.
  static java.lang.Object copy(java.lang.Object v, String kind, java.util.IdentityHashMap seen, long[] left, int depth) {
    check(depth <= 16 && --left[0] >= 0)
    if (v == null) {
      check(kind == null || kind == 'any')
      return null
    }
    java.lang.Class type = v.getClass()
    check(kind == null || kind == 'any' || type == TYPES[kind])
    if (type == java.lang.Integer || type == java.lang.Boolean) return v
    if (type == java.lang.Long) {
      check(kind != 'any' || v < java.lang.Integer.MIN_VALUE || v > java.lang.Integer.MAX_VALUE)
      if (v >= -SAFE && v <= SAFE) return v
      check(kind == null)
      return v.toString()
    }
    if (kind == null) {
      if (v instanceof java.math.BigInteger) return v.abs() <= SAFE ? v.longValue() : v.toString()
      if (v instanceof java.math.BigDecimal || v instanceof java.lang.Double || v instanceof java.lang.Float) return v.toString()
      if (v instanceof java.lang.Short || v instanceof java.lang.Byte) return v.intValue()
      if (v instanceof java.lang.CharSequence || v instanceof java.lang.Character) v = v.toString()
    }
    if (v instanceof java.lang.String) {
      left[0] -= v.length()
      check(left[0] >= 0)
      return v
    }
    check(kind == null || ITEMS.containsKey(kind) || type == java.util.ArrayList || type == java.util.LinkedHashMap)
    // Inputs reject any shared container. Results only reject cycles.
    check(seen.put(v, true) == null)
    java.lang.Object out
    if (v instanceof java.util.Map) {
      check(v.size() <= left[0])
      out = new java.util.LinkedHashMap()
      for (entry in v.entrySet()) {
        java.lang.Object key = entry.key
        check(key instanceof java.lang.String || (kind == null &&
          (key instanceof java.lang.CharSequence || key instanceof java.lang.Integer || key instanceof java.lang.Long)))
        left[0] -= key.toString().length()
        out.put(key.toString(), copy(entry.value, kind, seen, left, depth + 1))
      }
      check(out.size() == v.size())
    } else {
      check(v instanceof java.util.List || type.isArray())
      int size = v instanceof java.util.List ? v.size() : java.lang.reflect.Array.getLength(v)
      check(size <= left[0])
      String item = ITEMS.get(kind) ?: kind
      out = new java.util.ArrayList()
      for (x in v) out.add(copy(x, item, seen, left, depth + 1))
    }
    if (kind == null) seen.remove(v)
    return out
  }
  static java.lang.Object snapshot(java.lang.Object v) {
    return copy(v, null, new java.util.IdentityHashMap(), [8388608L] as long[], 0)
  }

  static String capture(java.util.List args, java.util.List kinds) {
    try {
      java.util.IdentityHashMap seen = new java.util.IdentityHashMap()
      long[] left = [LIMIT] as long[]
      java.util.List copies = []
      for (int i = 0; i < args.size(); i++) copies.add(copy(args[i], kinds[i], seen, left, 0))
      String json = groovy.json.JsonOutput.toJson(copies)
      return json.getBytes('UTF-8').length <= LIMIT ? json : null
    } catch (java.lang.Exception e) {
      return null
    }
  }

  static boolean append(String row, long limit) {
    java.io.File file = new java.io.File(java.lang.System.getenv('FAST_ANYTHING_OUTPUT'))
    byte[] bytes = (row + '\n').getBytes('UTF-8')
    if (file.length() + bytes.length > limit) return false
    new java.io.FileOutputStream(file, true).withCloseable { it.write(bytes) }
    return true
  }

  static void save(String before, java.lang.Object value, java.util.List args, long ns) {
    if (before == null) return
    String tail
    try {
      tail = groovy.json.JsonOutput.toJson([value: snapshot(value), after: snapshot(args), ns: ns])
    } catch (java.lang.Exception e) {
      return
    }
    records = append('{"args":' + before + ',' + tail.substring(1), 8388608L) ? records + 1 : 16
  }

  // JsonSlurper may tolerate trailing text, so insist on exactly one array per line.
  static boolean single(String line) {
    int depth = 0
    boolean quoted = false
    for (int i = 0; i < line.length(); i++) {
      String c = line.substring(i, i + 1)
      if (quoted) {
        if (c == '\\') i++
        else if (c == '"') quoted = false
      } else if (c == '"') quoted = true
      else if (c == '[' || c == '{') depth++
      else if ((c == ']' || c == '}') && --depth == 0) return i == line.length() - 1 && line.startsWith('[')
    }
    return false
  }

  static java.lang.Object decode(java.lang.Object v, String kind, int depth) {
    check(depth <= 16)
    if (ITEMS.containsKey(kind)) {
      check(v instanceof java.util.List)
      java.util.List items = []
      for (x in v) items.add(decode(x, ITEMS[kind], depth + 1))
      if (kind == 'int[]') return items as int[]
      if (kind == 'long[]') return items as long[]
      if (kind == 'string[]') return items as java.lang.String[]
      return items
    }
    if (v instanceof java.lang.Integer || v instanceof java.lang.Long) {
      long n = v.longValue()
      check((kind == 'int' || kind == 'long' || kind == 'any') && n >= -SAFE && n <= SAFE)
      if (kind == 'long') return java.lang.Long.valueOf(n)
      if (n >= java.lang.Integer.MIN_VALUE && n <= java.lang.Integer.MAX_VALUE) return java.lang.Integer.valueOf((int) n)
      check(kind == 'any')
      return java.lang.Long.valueOf(n)
    }
    if (kind == 'any' && v instanceof java.util.List) return v.collect { decode(it, 'any', depth + 1) }
    if (kind == 'any' && v instanceof java.util.Map) {
      java.util.Map out = new java.util.LinkedHashMap()
      for (entry in v.entrySet()) out.put(entry.key, decode(entry.value, kind, depth + 1))
      return out
    }
    check(kind == 'bool' ? v instanceof java.lang.Boolean : kind == 'string' ? v instanceof java.lang.String :
      kind == 'any' && (v == null || v instanceof java.lang.Boolean || v instanceof java.lang.String))
    return v
  }

  static java.util.List cases(java.util.List kinds) {
    java.util.List all = []
    for (line in new java.io.File(java.lang.System.getenv('FAST_ANYTHING_INPUT')).readLines('UTF-8')) {
      check(line.getBytes('UTF-8').length <= LIMIT && single(line))
      java.lang.Object data = new groovy.json.JsonSlurper().parseText(line)
      check(data.size() == kinds.size())
      java.util.List args = []
      for (int i = 0; i < kinds.size(); i++) args.add(decode(data[i], kinds[i], 0))
      all.add(args)
    }
    return all
  }

  static void respond(java.lang.Object value, java.util.List args) {
    check(append(groovy.json.JsonOutput.toJson([value: snapshot(value), after: snapshot(args)]), 33554432L))
  }
}`;

const isGroovy = (file: string) => file.toLowerCase().endsWith('.groovy');
export const groovy: Adapter = {
  languages: ['groovy'],
  discover(text, file) {
    return isGroovy(file) ? declarations(text).map((d) => d.binding) : [];
  },
  instrument(text, file, target, mode) {
    if (!isGroovy(file) || target.parameterLengths) return;
    const found = declarations(text).find(
      ({ binding: b }) =>
        b.name === target.name &&
        b.line === target.line &&
        b.signature === target.signature &&
        b.parameters.join() === target.parameters.join(),
    );
    if (!found) return;
    const endings = (added: string) => (text.includes('\r\n') ? added.replaceAll('\n', '\r\n') : added);
    const entry = endings('\n' + probe(found, mode) + '\n');
    return text.slice(0, found.entry) + entry + text.slice(found.entry) + endings('\n' + helper + '\n');
  },
};
