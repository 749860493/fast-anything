// Java methods the shared managed reader leaves out: instance methods, and static
// ones whose parameters or result are the program's own classes, records, enums,
// lists, sets and maps. The probe walks values by reflection and reads them back
// by their declared types, so the source only has to name the method.
import { lex, type Token } from '../managed/lex.js';
import type { Binding, ProbeMode, Shape } from '../types.js';

type Parameter = { type: string; name: string };
export type Rich = {
  binding: Binding;
  params: Parameter[];
  result: string;
  unit: boolean;
  owner: string; // the class that holds the method
  instance: boolean;
  open: number;
  end: number;
};

const identifier = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;
const modifiers = new Set(['public', 'private', 'protected', 'static', 'final']);
// Words that can stand right before `name(` without being its return type.
const keywords = new Set([
  ...modifiers,
  ...'abstract assert break case catch class continue default do else enum extends finally for goto if implements import instanceof interface native new package record return strictfp super switch synchronized this throw throws transient try volatile while yield var sealed permits non'.split(
    ' ',
  ),
]);
const exact: Record<string, Shape> = {
  int: 'int',
  long: 'int',
  boolean: 'bool',
  String: 'string',
  double: 'float',
  'int[]': 'ints',
  'long[]': 'ints',
  'String[]': 'strings',
};
// Values that cannot be captured as data and built again.
const refused =
  /\b(?:Object|Runnable|Callable|Function|BiFunction|Supplier|Consumer|BiConsumer|Predicate|BiPredicate|Comparator|Stream|IntStream|LongStream|DoubleStream|Iterator|Iterable|Future|CompletableFuture|Thread|Class|Optional|InputStream|OutputStream|Reader|Writer|Path|File|Number|CharSequence)\b|[?&]|\.\.\./;

/** Where the type that ends at token `last` begins, or -1. */
function typeStart(t: Token[], last: number): number {
  let i = last;
  const word = (k: number) => t[k]?.word ?? '';
  for (;;) {
    while (word(i) === ']') {
      if (word(i - 1) !== '[') return -1;
      i -= 2;
    }
    if (word(i) === '>') {
      let depth = 0;
      let k = i;
      for (; k > i - 96 && k >= 0; k--) {
        const w = word(k);
        if (w === '>') depth++;
        else if (w === '<') {
          if (!--depth) break;
        } else if (!identifier.test(w) && !['.', ',', '[', ']'].includes(w)) return -1;
      }
      if (depth || word(k) !== '<') return -1;
      i = k - 1;
    }
    if (!identifier.test(word(i)) || keywords.has(word(i))) return -1;
    if (word(i - 1) !== '.') return i;
    i -= 2;
  }
}

function parameters(t: Token[], text: string, from: number, to: number): Parameter[] | undefined {
  const params: Parameter[] = [];
  let depth = 0;
  let first = from;
  // `end` is one past the last token of the parameter that starts at `first`.
  const take = (end: number) => {
    if (end === first) return params.length === 0 && end === to;
    while (t[first]!.word === 'final') first++;
    if (t[first]!.word === '@') return false;
    const name = t[end - 1]!.word;
    if (end - first < 2 || !identifier.test(name) || keywords.has(name)) return false;
    if (typeStart(t, end - 2) !== first) return false;
    const type = text.slice(t[first]!.start, t[end - 2]!.end);
    if (refused.test(type) || params.some((p) => p.name === name)) return false;
    params.push({ name, type });
    return true;
  };
  for (let k = from; k < to; k++) {
    const w = t[k]!.word;
    if (w === '<' || w === '(' || w === '[') depth++;
    else if (w === '>' || w === ')' || w === ']') depth--;
    else if (w === ',' && !depth) {
      if (!take(k)) return;
      first = k + 1;
    }
  }
  return take(to) ? params : undefined;
}

export function declarations(text: string): Rich[] {
  const t = lex(text, 'java');
  if (!t) return [];
  const word = (i: number) => t[i]?.word ?? '';
  const names = new Map<string, number>();
  // The opening brace of every class that can hold a probe, with the class name.
  const owners = new Map<number, string>();
  const found: Rich[] = [];
  // A type of the program that takes the name of a built-in one is read as the program's.
  const own = new Set<string>();
  for (let i = 0; i < t.length; i++) {
    const { word: name, parent } = t[i]!;
    if (['class', 'record', 'enum', 'interface'].includes(name) && word(i - 1) !== '.')
      own.add(word(i + 1));
    if ((name === 'class' || name === 'record') && identifier.test(word(i + 1)) && word(i - 1) !== '.') {
      const inside = parent === -1 || owners.has(parent);
      let j = i + 2;
      const generic = word(j) === '<';
      while (j < i + 256 && word(j) && !['{', ';', '}'].includes(word(j)))
        j = word(j) === '(' ? t[j]!.pair + 1 : j + 1;
      if (word(j) === '{' && inside && !generic && !keywords.has(word(i + 1))) owners.set(j, word(i + 1));
    }
    if (!identifier.test(name) || word(i + 1) !== '(' || keywords.has(name)) continue;
    const close = t[i + 1]!.pair;
    let body = close + 1;
    // `throws A, b.C`
    if (word(body) === 'throws') {
      body++;
      while (identifier.test(word(body)) || word(body) === '.' || word(body) === ',') body++;
    }
    const next = word(body);
    const prev = word(i - 1);
    // Every declaration of the name counts, wherever it is: two make it ambiguous.
    if (
      (next === '{' || next === ';') &&
      (identifier.test(prev) || [']', '>'].includes(prev)) &&
      !keywords.has(prev)
    )
      names.set(name, (names.get(name) ?? 0) + 1);
    const owner = owners.get(parent);
    if (!owner || name === owner || name === 'main' || close - i > 512 || next !== '{') continue;
    const first = typeStart(t, i - 1);
    if (first < 0) continue;
    let start = first;
    while (modifiers.has(word(start - 1))) start--;
    // Annotations in front of the method are part of it; a generic or synchronized method is left out.
    let before = start - 1;
    while (identifier.test(word(before)) && word(before - 1) === '@') before -= 2;
    if (![';', '{', '}'].includes(word(before))) continue;
    const result = text.slice(t[first]!.start, t[i - 1]!.end);
    const unit = result === 'void';
    if (!unit && refused.test(result)) continue;
    const params = parameters(t, text, i + 2, close);
    if (!params || params.some((p) => p.name === name)) continue;
    const instance = !t.slice(start, first).some((token) => token.word === 'static');
    const open = t[body]!;
    const binding: Binding = {
      name,
      line: t[start]!.line,
      parameters: [
        ...(instance ? (['json'] as Shape[]) : []),
        ...params.map((p) => (own.has(p.type.replace('[]', '')) ? undefined : exact[p.type]) ?? 'json'),
      ],
      signature:
        owner +
        '.' +
        t
          .slice(start, body)
          .map((token) => token.word)
          .join(' '),
    };
    found.push({
      binding,
      params,
      result,
      unit,
      owner,
      instance,
      open: open.start,
      end: t[open.pair]!.end,
    });
  }
  return found.filter((d) => names.get(d.binding.name) === 1);
}

export function instrument(text: string, d: Rich, mode: ProbeMode): string {
  const entry = mode === 'record' ? record(d) : replay(d);
  return (
    text.slice(0, d.open) +
    '{\n' +
    entry +
    '\n' +
    text.slice(d.open + 1, d.end) +
    `\nprivate static final class __faCalls {
    static final java.util.concurrent.atomic.AtomicBoolean busy = new java.util.concurrent.atomic.AtomicBoolean();
    static final int OUTPUT_LIMIT = ${mode === 'record' ? 8 : 32} * 1024 * 1024;
    ${codec}
    ${mode === 'record' ? writer : reader}
  }\n` +
    text.slice(d.end)
  );
}

const lookup = (d: Rich) =>
  `__faCalls.types(${d.owner}.class, "${d.binding.name}", ${d.params.length}, ${d.instance})`;

function record(d: Rich) {
  const args = d.params.map((p) => p.name).join(', ');
  const all = [...(d.instance ? ['this'] : []), ...d.params.map((p) => p.name)].join(', ');
  return `if (__faCalls.claim()) {
    try {
      java.lang.reflect.Type[] __faCallsTypes = ${lookup(d)};
      Object[] __faCallsArgs = new Object[]{${all}};
      String __faCallsBefore = __faCalls.capture(__faCallsArgs, __faCallsTypes);
      if (__faCallsBefore != null) {
        long __faCallsTime = java.lang.System.nanoTime();
        ${d.unit ? '' : d.result + ' __faCallsValue = '}${d.binding.name}(${args});
        __faCalls.save(__faCallsBefore, ${d.unit ? 'null' : '__faCallsValue'}, __faCallsArgs, __faCallsTypes, java.lang.System.nanoTime() - __faCallsTime);
        return${d.unit ? '' : ' __faCallsValue'};
      }
    } finally { __faCalls.busy.set(false); }
  }`;
}

function replay(d: Rich) {
  return String.raw`if (__faCalls.busy.compareAndSet(false,true)) {
    try (java.io.BufferedReader __faCallsIn = java.nio.file.Files.newBufferedReader(
        java.nio.file.Paths.get(java.lang.System.getenv("FAST_ANYTHING_INPUT")))) {
      java.lang.reflect.Type[] __faCallsTypes = ${lookup(d)};
      String __faCallsLine;
      while ((__faCallsLine = __faCallsIn.readLine()) != null) {
        Object[] __faCallsArgs = __faCalls.read(__faCallsLine, __faCallsTypes);
        Object __faCallsValue = __faCalls.call(__faCallsArgs, ${d.instance});
        __faCalls.append("{\"value\":" + __faCalls.json(__faCallsValue, __faCallsTypes[__faCallsTypes.length - 1], false)
           + ",\"after\":" + __faCalls.all(__faCallsArgs, __faCallsTypes, false) + "}");
      }
    } catch (Throwable __faCallsError) { java.lang.System.exit(2); }
    java.lang.System.exit(0);
  }`;
}

// Values are written by what they are declared to be: a field of type `List<Order>` is an array of
// objects, a `Map` an array of pairs. A value of another class than its declared one is refused,
// since reading it back would build the declared one.
const codec = String.raw`
    static final long SAFE = 9007199254740991L;
    static final int LIMIT = 8 * 1024 * 1024;
    static java.lang.reflect.Method target;
    /** The declared types of the receiver, the parameters and the result, in that order. */
    static java.lang.reflect.Type[] types(Class<?> owner, String name, int count, boolean instance) {
      java.lang.reflect.Method found = null;
      for (java.lang.reflect.Method m : owner.getDeclaredMethods())
        if (m.getName().equals(name) && m.getParameterCount() == count && !m.isSynthetic()) {
          if (found != null) throw new IllegalArgumentException();
          found = m;
        }
      if (found == null) throw new IllegalArgumentException();
      found.setAccessible(true);
      target = found;
      java.util.ArrayList<java.lang.reflect.Type> out = new java.util.ArrayList<>();
      if (instance) out.add(owner);
      out.addAll(java.util.Arrays.asList(found.getGenericParameterTypes()));
      out.add(found.getGenericReturnType());
      return out.toArray(new java.lang.reflect.Type[0]);
    }
    static void append(String row) throws java.io.IOException {
      java.io.File file = new java.io.File(java.lang.System.getenv("FAST_ANYTHING_OUTPUT"));
      byte[] bytes = (row + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8);
      if (file.length() + bytes.length > OUTPUT_LIMIT) throw new IllegalArgumentException();
      java.nio.file.Files.write(file.toPath(), bytes, java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
    }
    static String all(Object[] args, java.lang.reflect.Type[] types, boolean input) {
      StringBuilder out = new StringBuilder("[");
      java.util.IdentityHashMap<Object, Boolean> seen = new java.util.IdentityHashMap<>();
      for (int i = 0; i < args.length; i++) {
        if (i > 0) out.append(',');
        encode(args[i], types[i], input, out, seen, 0);
      }
      return out.append(']').toString();
    }
    static String json(Object x, java.lang.reflect.Type type, boolean input) {
      StringBuilder out = new StringBuilder();
      if (type == void.class) return "null";
      encode(x, type, input, out, new java.util.IdentityHashMap<>(), 0);
      return out.toString();
    }
    static Class<?> raw(java.lang.reflect.Type type) {
      if (type instanceof Class) return (Class<?>) type;
      if (type instanceof java.lang.reflect.ParameterizedType) return (Class<?>) ((java.lang.reflect.ParameterizedType) type).getRawType();
      throw new IllegalArgumentException();
    }
    static java.lang.reflect.Type arg(java.lang.reflect.Type type, int i) {
      if (!(type instanceof java.lang.reflect.ParameterizedType)) throw new IllegalArgumentException();
      return ((java.lang.reflect.ParameterizedType) type).getActualTypeArguments()[i];
    }
    /** The fields that make an object of the program, from its first class down. */
    static java.util.List<java.lang.reflect.Field> fields(Class<?> c) {
      java.util.ArrayList<java.lang.reflect.Field> out = new java.util.ArrayList<>();
      java.util.HashSet<String> names = new java.util.HashSet<>();
      for (Class<?> k = c; k != Object.class && k != java.lang.Record.class; k = k.getSuperclass()) {
        if (k == null || k.getClassLoader() == null || k.getTypeParameters().length > 0) throw new IllegalArgumentException();
        for (java.lang.reflect.Field f : k.getDeclaredFields()) {
          if (java.lang.reflect.Modifier.isStatic(f.getModifiers())) continue;
          // An inner class carries its outer object, which is not data.
          if (f.isSynthetic()) throw new IllegalArgumentException();
          if (!names.add(f.getName())) throw new IllegalArgumentException();
          f.setAccessible(true);
          out.add(f);
        }
      }
      return out;
    }
    static void text(String s, int limit, StringBuilder out) {
      if (s.length() > limit) throw new IllegalArgumentException();
      out.append('"');
      for (int i=0; i<s.length(); i++) {
        char c = s.charAt(i);
        if (c == '"' || c == '\\') out.append('\\').append(c);
        else if (c < 32 || Character.isSurrogate(c)) {
          out.append("\\u").append(Integer.toHexString(c + 65536), 1, 5);
        } else out.append(c);
      }
      out.append('"');
    }
    static void encode(Object x, java.lang.reflect.Type type, boolean input, StringBuilder out,
        java.util.IdentityHashMap<Object, Boolean> seen, int depth) {
      int limit = input ? LIMIT / 4 : LIMIT;
      if (depth > 32 || out.length() > limit) throw new IllegalArgumentException();
      Class<?> c = raw(type);
      if (x == null) {
        if (c.isPrimitive()) throw new IllegalArgumentException();
        out.append("null");
      } else if (c == String.class) text((String) x, limit, out);
      else if (c == char.class || c == Character.class) text(String.valueOf(x), limit, out);
      else if (c == long.class || c == Long.class || c == int.class || c == Integer.class
          || c == short.class || c == Short.class || c == byte.class || c == Byte.class) {
        long n = ((Number) x).longValue();
        if (n > SAFE || n < -SAFE) {
          if (input) throw new IllegalArgumentException();
          out.append('"').append(n).append('"');
        } else out.append(n);
      } else if (c == double.class || c == Double.class || c == float.class || c == Float.class) {
        double d = ((Number) x).doubleValue();
        if (Double.isNaN(d) || Double.isInfinite(d)) throw new IllegalArgumentException();
        out.append(c == float.class || c == Float.class ? Float.toString((float) d) : Double.toString(d));
      } else if (c == boolean.class || c == Boolean.class) out.append(x);
      else if (c.isEnum()) {
        if (x.getClass() != c && x.getClass().getSuperclass() != c) throw new IllegalArgumentException();
        text(((Enum<?>) x).name(), limit, out);
      } else {
        // One object reached twice would come back as two.
        if (seen.put(x, true) != null) throw new IllegalArgumentException();
        if (c.isArray()) {
          int n = java.lang.reflect.Array.getLength(x);
          if (n > 300000 || x.getClass() != c) throw new IllegalArgumentException();
          out.append('[');
          for (int i=0; i<n; i++) {
            if (i > 0) out.append(',');
            encode(java.lang.reflect.Array.get(x,i), c.getComponentType(), input, out, seen, depth + 1);
          }
          out.append(']');
        } else if (java.util.Map.class.isAssignableFrom(c)) {
          java.util.Map<?, ?> map = (java.util.Map<?, ?>) x;
          if (map.size() > 300000 || !x.getClass().getName().startsWith("java.util.")) throw new IllegalArgumentException();
          out.append('[');
          boolean first = true;
          for (java.util.Map.Entry<?, ?> e : map.entrySet()) {
            if (!first) out.append(',');
            first = false;
            out.append('[');
            encode(e.getKey(), arg(type, 0), input, out, seen, depth + 1);
            out.append(',');
            encode(e.getValue(), arg(type, 1), input, out, seen, depth + 1);
            out.append(']');
          }
          out.append(']');
        } else if (java.util.Collection.class.isAssignableFrom(c)) {
          java.util.Collection<?> items = (java.util.Collection<?>) x;
          if (items.size() > 300000 || !x.getClass().getName().startsWith("java.util.")) throw new IllegalArgumentException();
          out.append('[');
          boolean first = true;
          for (Object item : items) {
            if (!first) out.append(',');
            first = false;
            encode(item, arg(type, 0), input, out, seen, depth + 1);
          }
          out.append(']');
        } else {
          if (x.getClass() != c) throw new IllegalArgumentException();
          out.append('{');
          boolean first = true;
          try {
            for (java.lang.reflect.Field f : fields(c)) {
              if (!first) out.append(',');
              first = false;
              text(f.getName(), limit, out);
              out.append(':');
              encode(f.get(x), f.getGenericType(), input, out, seen, depth + 1);
            }
          } catch (IllegalAccessException e) { throw new IllegalArgumentException(); }
          out.append('}');
        }
        if (!input) seen.remove(x);
      }
      if (out.length() > limit) throw new IllegalArgumentException();
    }`;

const writer = String.raw`
    static volatile int records, attempts;
    static boolean claim() {
      if (records >= 16 || attempts >= 64 || !busy.compareAndSet(false,true)) return false;
      attempts++;
      return true;
    }
    static String capture(Object[] args, java.lang.reflect.Type[] types) {
      try {
        String s = all(args, types, true);
        return s.getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= LIMIT/4 ? s : null;
      } catch (RuntimeException e) { return null; }
    }
    static void save(String before, Object value, Object[] after, java.lang.reflect.Type[] types, long ns) {
      if (records >= 16) return;
      try {
        append("{\"args\":" + before + ",\"value\":" + json(value, types[types.length - 1], false)
          + ",\"after\":" + all(after, types, false) + ",\"ns\":" + ns + "}");
        records++;
      } catch (Exception ignored) {}
    }`;

// A small JSON reader, then a walk that builds each value as its declared type.
const reader = String.raw`
    final String line;
    int pos;
    __faCalls(String s) {
      if (s.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > LIMIT/4) throw new IllegalArgumentException();
      line = s;
    }
    static Object call(Object[] args, boolean instance) throws Exception {
      Object[] rest = instance ? java.util.Arrays.copyOfRange(args, 1, args.length) : args;
      try {
        return target.invoke(instance ? args[0] : null, rest);
      } finally {
        if (instance) java.lang.System.arraycopy(rest, 0, args, 1, rest.length);
      }
    }
    static Object[] read(String line, java.lang.reflect.Type[] types) throws Exception {
      __faCalls p = new __faCalls(line);
      Object parsed = p.value(0);
      if (p.pos != line.length() || !(parsed instanceof java.util.List)) throw new IllegalArgumentException();
      java.util.List<?> items = (java.util.List<?>) parsed;
      if (items.size() != types.length - 1) throw new IllegalArgumentException();
      Object[] out = new Object[items.size()];
      for (int i = 0; i < out.length; i++) out[i] = build(items.get(i), types[i], 0);
      // What cannot be written again as input is not a case.
      all(out, types, true);
      if (types.length - 1 > target.getParameterCount() && out[0] == null) throw new IllegalArgumentException();
      return out;
    }
    char peek() { return line.charAt(pos); }
    void take(char c) { if (line.charAt(pos++) != c) throw new IllegalArgumentException(); }
    /** null, Boolean, String, a number as its own text in a StringBuilder, a List or a LinkedHashMap. */
    Object value(int depth) {
      if (depth > 80) throw new IllegalArgumentException();
      char c = peek();
      if (c == '[') {
        pos++;
        java.util.ArrayList<Object> out = new java.util.ArrayList<>();
        while (peek() != ']') {
          if (!out.isEmpty()) take(',');
          if (out.size() >= 300000) throw new IllegalArgumentException();
          out.add(value(depth + 1));
        }
        pos++;
        return out;
      }
      if (c == '{') {
        pos++;
        java.util.LinkedHashMap<String, Object> out = new java.util.LinkedHashMap<>();
        while (peek() != '}') {
          if (!out.isEmpty()) take(',');
          String key = string();
          take(':');
          if (out.containsKey(key)) throw new IllegalArgumentException();
          out.put(key, value(depth + 1));
        }
        pos++;
        return out;
      }
      if (c == '"') return string();
      if (line.startsWith("true",pos)) { pos += 4; return Boolean.TRUE; }
      if (line.startsWith("false",pos)) { pos += 5; return Boolean.FALSE; }
      if (line.startsWith("null",pos)) { pos += 4; return null; }
      int start = pos;
      while (pos < line.length() && "+-.eE0123456789".indexOf(line.charAt(pos)) >= 0) pos++;
      if (pos == start) throw new IllegalArgumentException();
      return new StringBuilder(line.substring(start, pos));
    }
    String string() {
      take('"');
      StringBuilder value = new StringBuilder();
      while (peek() != '"') {
        char c = line.charAt(pos++);
        if (c < 32) throw new IllegalArgumentException();
        if (c == '\\') {
          char esc = line.charAt(pos++);
          if (esc == 'u') {
            int n = 0;
            for (int i=0; i<4; i++) {
              char hex = line.charAt(pos++);
              int d = hex <= 127 ? Character.digit(hex,16) : -1;
              if (d < 0) throw new IllegalArgumentException();
              n = n*16 + d;
            }
            c = (char)n;
          } else {
            int k = "\"\\/bfnrt".indexOf(esc);
            c = "\"\\/\b\f\n\r\t".charAt(k);
          }
        }
        value.append(c);
      }
      pos++;
      return value.toString();
    }
    static long whole(Object j) {
      if (!(j instanceof StringBuilder)) throw new IllegalArgumentException();
      long n = Long.parseLong(j.toString());
      if (n < -SAFE || n > SAFE) throw new IllegalArgumentException();
      return n;
    }
    static java.util.List<?> list(Object j) {
      if (!(j instanceof java.util.List)) throw new IllegalArgumentException();
      return (java.util.List<?>) j;
    }
    @SuppressWarnings({"unchecked", "rawtypes"})
    static Object build(Object j, java.lang.reflect.Type type, int depth) throws Exception {
      if (depth > 32) throw new IllegalArgumentException();
      Class<?> c = raw(type);
      if (j == null) {
        if (c.isPrimitive()) throw new IllegalArgumentException();
        return null;
      }
      if (c == String.class) return (String) j;
      if (c == char.class || c == Character.class) {
        String s = (String) j;
        if (s.length() != 1) throw new IllegalArgumentException();
        return s.charAt(0);
      }
      if (c == long.class || c == Long.class) return whole(j);
      if (c == int.class || c == Integer.class) return Math.toIntExact(whole(j));
      if (c == short.class || c == Short.class) { long n = whole(j); if ((short) n != n) throw new IllegalArgumentException(); return (short) n; }
      if (c == byte.class || c == Byte.class) { long n = whole(j); if ((byte) n != n) throw new IllegalArgumentException(); return (byte) n; }
      if (c == double.class || c == Double.class || c == float.class || c == Float.class) {
        if (!(j instanceof StringBuilder)) throw new IllegalArgumentException();
        double d = Double.parseDouble(j.toString());
        if (Double.isNaN(d) || Double.isInfinite(d)) throw new IllegalArgumentException();
        return c == float.class || c == Float.class ? (Object) (float) d : (Object) d;
      }
      if (c == boolean.class || c == Boolean.class) return (Boolean) j;
      if (c.isEnum()) return Enum.valueOf((Class<Enum>) c, (String) j);
      if (c.isArray()) {
        java.util.List<?> items = list(j);
        Object out = java.lang.reflect.Array.newInstance(c.getComponentType(), items.size());
        for (int i = 0; i < items.size(); i++)
          java.lang.reflect.Array.set(out, i, build(items.get(i), c.getComponentType(), depth + 1));
        return out;
      }
      if (java.util.Map.class.isAssignableFrom(c)) {
        java.util.Map out = c.isInterface() ? (java.util.SortedMap.class.isAssignableFrom(c) ? new java.util.TreeMap() : new java.util.LinkedHashMap())
          : (java.util.Map) fresh(c);
        for (Object pair : list(j)) {
          java.util.List<?> two = list(pair);
          if (two.size() != 2) throw new IllegalArgumentException();
          Object key = build(two.get(0), arg(type, 0), depth + 1);
          if (out.containsKey(key)) throw new IllegalArgumentException();
          out.put(key, build(two.get(1), arg(type, 1), depth + 1));
        }
        return out;
      }
      if (java.util.Collection.class.isAssignableFrom(c)) {
        java.util.Collection out = !c.isInterface() ? (java.util.Collection) fresh(c)
          : java.util.SortedSet.class.isAssignableFrom(c) ? new java.util.TreeSet()
          : java.util.Set.class.isAssignableFrom(c) ? new java.util.LinkedHashSet()
          : java.util.Queue.class.isAssignableFrom(c) ? new java.util.ArrayDeque()
          : new java.util.ArrayList();
        for (Object item : list(j)) out.add(build(item, arg(type, 0), depth + 1));
        if (out.size() != list(j).size()) throw new IllegalArgumentException();
        return out;
      }
      if (!(j instanceof java.util.Map)) throw new IllegalArgumentException();
      java.util.Map<String, Object> given = (java.util.Map<String, Object>) j;
      java.util.List<java.lang.reflect.Field> fields = fields(c);
      if (given.size() != fields.size()) throw new IllegalArgumentException();
      for (java.lang.reflect.Field f : fields) if (!given.containsKey(f.getName())) throw new IllegalArgumentException();
      if (c.isRecord()) {
        java.lang.reflect.RecordComponent[] parts = c.getRecordComponents();
        Class<?>[] kinds = new Class<?>[parts.length];
        Object[] values = new Object[parts.length];
        for (int i = 0; i < parts.length; i++) {
          kinds[i] = parts[i].getType();
          values[i] = build(given.get(parts[i].getName()), parts[i].getGenericType(), depth + 1);
        }
        java.lang.reflect.Constructor<?> make = c.getDeclaredConstructor(kinds);
        make.setAccessible(true);
        return make.newInstance(values);
      }
      // A plain class is made without running its constructor, then filled field by field.
      Class<?> factory = Class.forName("sun.reflect.ReflectionFactory");
      Object maker = factory.getMethod("getReflectionFactory").invoke(null);
      java.lang.reflect.Constructor<?> empty = (java.lang.reflect.Constructor<?>) factory
        .getMethod("newConstructorForSerialization", Class.class, java.lang.reflect.Constructor.class)
        .invoke(maker, c, Object.class.getDeclaredConstructor());
      Object out = empty.newInstance();
      for (java.lang.reflect.Field f : fields) f.set(out, build(given.get(f.getName()), f.getGenericType(), depth + 1));
      return out;
    }
    static Object fresh(Class<?> c) throws Exception {
      if (!c.getName().startsWith("java.util.")) throw new IllegalArgumentException();
      return c.getDeclaredConstructor().newInstance();
    }`;
