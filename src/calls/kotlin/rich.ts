// Kotlin functions the shared managed reader leaves out: methods of a class, and top-level
// functions whose parameters or result are the program's own classes, enums, lists, sets and
// maps. The probe walks values by JVM reflection and reads them back by their declared types,
// so the source only has to name the function.
import { lex, type Token } from '../managed/lex.js';
import type { Binding, ProbeMode, Shape } from '../types.js';

type Parameter = { type: string; name: string };
export type Rich = {
  binding: Binding;
  params: Parameter[];
  owner: string; // the class that holds the method, or '' at the top of the file
  open: number;
  end: number;
};

const identifier = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;
// Modifiers a function may carry and still be called and found by its own name.
const plain = new Set(['public', 'private', 'protected', 'open', 'final', 'override']);
const modifiers = new Set([
  ...plain,
  ...'internal abstract suspend inline operator infix tailrec external actual expect'.split(' '),
]);
const keywords = new Set(
  'as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while'.split(
    ' ',
  ),
);
const exact: Record<string, Shape> = {
  Int: 'int',
  Long: 'int',
  Boolean: 'bool',
  String: 'string',
  Double: 'float',
  IntArray: 'ints',
  LongArray: 'ints',
  'Array<String>': 'strings',
  'List<String>': 'strings',
  'List<Int>': 'ints',
};
// Values that cannot be captured as data and built again.
const refused =
  /\b(?:Any|Nothing|Unit|Number|CharSequence|Comparable|Comparator|Sequence|Iterator|Iterable|Lazy|Regex|Thread|File|Path|Pair|Triple|Result|Flow|Deferred|Job|KClass|Class|InputStream|OutputStream|Reader|Writer|Function\d*|in|out|suspend|dynamic)\b|->|[*&@(]/;
// Names the probe writes without a package: a file that gives one of them another meaning is left alone.
const taken = new Set(
  'Any Array Boolean Int Long Double Float Short Byte Char String StringBuilder Number Enum Throwable Exception IllegalArgumentException Class Nothing Suppress Volatile java kotlin arrayOfNulls'.split(
    ' ',
  ),
);

function parameters(t: Token[], text: string, from: number, to: number): Parameter[] | undefined {
  const params: Parameter[] = [];
  let first = from;
  const take = (end: number) => {
    if (end === first) return params.length === 0 && end === to;
    const name = t[first]!.word;
    if (!identifier.test(name) || keywords.has(name) || t[first + 1]?.word !== ':') return false;
    let last = end;
    for (let k = first + 2; k < end; k++) {
      if (t[k]!.word !== '=') continue;
      // A default has already been used by the time the function runs.
      const value = text.slice(t[k + 1]?.start ?? 0, t[end - 1]!.end);
      if (!/^(?:-?\d+[Ll]?|-?\d+\.\d+|true|false)$/.test(value)) return false;
      last = k;
      break;
    }
    if (last - first < 3) return false;
    const type = text.slice(t[first + 2]!.start, t[last - 1]!.end).replace(/\s+/g, '');
    if (refused.test(type) || params.some((p) => p.name === name)) return false;
    params.push({ name, type });
    return true;
  };
  let depth = 0;
  for (let k = from; k < to; k++) {
    const w = t[k]!.word;
    if (w === '<' || w === '(' || w === '[') depth++;
    else if (w === '>' || w === ')' || w === ']') depth--;
    else if (w === ',' && !depth) {
      if (!take(k)) return;
      first = k + 1;
    }
  }
  // A comma may close the list.
  if (first === to && params.length) return params;
  return take(to) ? params : undefined;
}

export function declarations(text: string): Rich[] {
  const t = lex(text, 'kotlin');
  if (!t) return [];
  const word = (i: number) => t[i]?.word ?? '';
  const names = new Map<string, number>();
  // The opening brace of every class that can hold a probe, with the class name.
  const owners = new Map<number, string>();
  const own = new Set<string>();
  const found: Rich[] = [];
  for (let i = 0; i < t.length; i++) {
    const { word: name, parent } = t[i]!;
    // A name in backticks is the same name: it makes the plain one ambiguous.
    if (name.startsWith('\x60') && word(i + 1) === '(') names.set(name.slice(1, -1), 2);
    if (name === 'import') {
      let j = i + 1;
      while (word(j + 1) === '.') j += 2;
      const last = word(j + 1) === 'as' ? word(j + 2) : word(j);
      if (taken.has(last) && word(i + 1) !== 'kotlin') return [];
    }
    if (['class', 'interface', 'object', 'typealias'].includes(name) && word(i - 1) !== ':') {
      const declared = word(i + 1);
      if (word(i - 1) !== ':' && word(i + 1) !== ':' && identifier.test(declared)) {
        if (taken.has(declared)) return [];
        own.add(declared);
      }
    }
    if (name === 'class' && word(i - 1) !== ':' && identifier.test(word(i + 1)) && parent === -1) {
      const special = ['enum', 'annotation', 'value', 'inline', 'sealed', 'abstract', 'inner'].includes(
        word(i - 1),
      );
      let j = i + 2;
      const generic = word(j) === '<';
      // Up to the body: the constructor and what the class extends come first.
      while (j < i + 512 && word(j) && word(j) !== '{') {
        if (
          ['fun', 'class', 'val', 'var', 'object', 'interface', '}'].includes(word(j)) &&
          t[j]!.parent === -1
        )
          break;
        j = ['(', '['].includes(word(j)) ? t[j]!.pair + 1 : j + 1;
      }
      if (word(j) === '{' && t[j]!.parent === -1 && !generic && !special) owners.set(j, word(i + 1));
    }
    if (name !== 'fun') continue;
    // `fun <T> f(`, `fun A.f(` and `fun interface` are counted by name and left out.
    let at = i + 1;
    if (word(at) === '<') {
      let depth = 0;
      for (; at < i + 64 && word(at); at++) {
        if (word(at) === '<') depth++;
        if (word(at) === '>' && !--depth) break;
      }
      at++;
    }
    while (word(at + 1) === '.' || word(at + 1) === '?') at += word(at + 1) === '?' ? 1 : 2;
    const called = word(at);
    if (!identifier.test(called) || word(at + 1) !== '(') continue;
    names.set(called, (names.get(called) ?? 0) + 1);
    if (at !== i + 1 || called === 'main') continue;
    const owner = parent === -1 ? '' : owners.get(parent);
    if (owner === undefined) continue;
    const close = t[at + 1]!.pair;
    if (close - at > 512) continue;
    let start = i;
    while (modifiers.has(word(start - 1))) start--;
    if (t.slice(start, i).some((token) => !plain.has(token.word))) continue;
    // An annotation in front may change the name the function has on the JVM.
    const before = word(start - 1);
    if (word(start - 2) === '@' || (before === ')' && word(t[start - 1]!.pair - 2) === '@')) continue;
    let body = close + 1;
    let result = 'Unit';
    if (word(body) === ':') {
      body++;
      while (body < close + 48 && word(body) && !['{', '=', 'fun', 'val', 'var', '}'].includes(word(body)))
        body++;
      result = text.slice(t[close + 2]!.start, t[body - 1]!.end).replace(/\s+/g, '');
    }
    if (word(body) !== '{') continue;
    if (result !== 'Unit' && refused.test(result)) continue;
    const params = parameters(t, text, at + 2, close);
    if (!params || params.some((p) => p.name === called || taken.has(p.name))) continue;
    const shape = (type: string): Shape => {
      const base = /^[^<?]*/.exec(type)![0];
      const inner = [...type.matchAll(/[\p{ID_Start}_][\p{ID_Continue}]*/gu)].map((m) => m[0]);
      return own.has(base) || inner.some((n) => own.has(n)) ? 'json' : (exact[type] ?? 'json');
    };
    const open = t[body]!;
    found.push({
      binding: {
        name: called,
        line: t[start]!.line,
        parameters: [...(owner ? (['json'] as Shape[]) : []), ...params.map((p) => shape(p.type))],
        signature:
          (owner ? owner + '.' : '') +
          t
            .slice(start, body)
            .map((token) => token.word)
            .join(' '),
      },
      params,
      owner,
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
    text.slice(d.open + 1) +
    `\nprivate object __faCalls {
    val busy = java.util.concurrent.atomic.AtomicBoolean()
    const val OUTPUT_LIMIT = ${mode === 'record' ? 8 : 32} * 1024 * 1024
    ${codec}
    ${mode === 'record' ? writer : reader}
}\n`
  );
}

// A top-level function lives in the class the compiler makes for its file.
const lookup = (d: Rich) =>
  `__faCalls.types(${d.owner ? d.owner + '::class.java' : 'java.lang.invoke.MethodHandles.lookup().lookupClass()'}, "${d.binding.name}", ${d.params.length}, ${d.owner !== ''})`;

function record(d: Rich) {
  const args = d.params.map((p) => p.name).join(', ');
  const all = [...(d.owner ? ['this'] : []), ...d.params.map((p) => p.name)].join(', ');
  return `if (__faCalls.claim()) {
    try {
      val __faCallsTypes = ${lookup(d)}
      val __faCallsArgs = kotlin.arrayOf<kotlin.Any?>(${all})
      val __faCallsBefore = if (__faCallsTypes == null) null else __faCalls.capture(__faCallsArgs, __faCallsTypes)
      if (__faCallsTypes != null && __faCallsBefore != null) {
        val __faCallsTime = java.lang.System.nanoTime()
        val __faCallsValue = ${d.binding.name}(${args})
        __faCalls.save(__faCallsBefore, __faCallsValue, __faCallsArgs, __faCallsTypes, java.lang.System.nanoTime() - __faCallsTime)
        return __faCallsValue
      }
    } finally { __faCalls.busy.set(false) }
  }`;
}

function replay(d: Rich) {
  return String.raw`if (__faCalls.busy.compareAndSet(false,true)) {
    val __faCallsExit = try {
      val __faCallsTypes = ${lookup(d)}!!
      java.nio.file.Files.newBufferedReader(java.nio.file.Paths.get(java.lang.System.getenv("FAST_ANYTHING_INPUT"))).useLines { __faCallsLines ->
        for (__faCallsLine in __faCallsLines) {
          val __faCallsArgs = __faCalls.read(__faCallsLine, __faCallsTypes)
          val __faCallsValue = __faCalls.call(__faCallsArgs, ${d.owner !== ''})
          __faCalls.append("{\"value\":" + __faCalls.json(__faCallsValue, __faCallsTypes[__faCallsTypes.size - 1], false)
            + ",\"after\":" + __faCalls.all(__faCallsArgs, __faCallsTypes, false) + "}")
        }
      }
      0
    } catch (__faCallsError: kotlin.Throwable) { 2 }
    kotlin.system.exitProcess(__faCallsExit)
  }`;
}

// Values are written by what they are declared to be: a property of type `List<Order>` is an
// array of objects, a `Map` an array of pairs. A value of another class than its declared one is
// refused, since reading it back would build the declared one.
const codec = String.raw`
    const val SAFE = 9007199254740991L
    const val LIMIT = 8 * 1024 * 1024
    var target: java.lang.reflect.Method? = null
    fun bad(): Nothing = throw IllegalArgumentException()
    /** The declared types of the receiver, the parameters and the result, in that order. */
    fun types(owner: Class<*>, name: String, count: Int, instance: Boolean): Array<java.lang.reflect.Type>? {
      var found: java.lang.reflect.Method? = null
      for (m in owner.declaredMethods)
        if (m.name == name && m.parameterCount == count && !m.isSynthetic) {
          if (found != null) return null
          found = m
        }
      val method = found ?: return null
      if (java.lang.reflect.Modifier.isStatic(method.modifiers) == instance) return null
      return try {
        method.isAccessible = true
        target = method
        val out = java.util.ArrayList<java.lang.reflect.Type>()
        if (instance) out.add(owner)
        for (p in method.genericParameterTypes) out.add(p)
        out.add(method.genericReturnType)
        out.toTypedArray()
      } catch (e: Exception) { null }
    }
    fun append(row: String) {
      val file = java.io.File(java.lang.System.getenv("FAST_ANYTHING_OUTPUT"))
      val bytes = (row + "\n").toByteArray(Charsets.UTF_8)
      if (file.length() + bytes.size > OUTPUT_LIMIT) bad()
      file.appendBytes(bytes)
    }
    fun all(args: Array<Any?>, types: Array<java.lang.reflect.Type>, input: Boolean): String {
      val out = StringBuilder("[")
      val seen = java.util.IdentityHashMap<Any, Boolean>()
      for (i in args.indices) {
        if (i > 0) out.append(',')
        encode(args[i], types[i], input, out, seen, 0)
      }
      return out.append(']').toString()
    }
    fun json(x: Any?, type: java.lang.reflect.Type, input: Boolean): String {
      if (type is Class<*> && type.name == "void") return "null"
      val out = StringBuilder()
      encode(x, type, input, out, java.util.IdentityHashMap<Any, Boolean>(), 0)
      return out.toString()
    }
    fun raw(type: java.lang.reflect.Type): Class<*> = when (type) {
      is Class<*> -> type
      is java.lang.reflect.ParameterizedType -> type.rawType as Class<*>
      // "List<Base>" of an open class is written "List<? extends Base>" for Java.
      is java.lang.reflect.WildcardType ->
        if (type.lowerBounds.isEmpty() && type.upperBounds.size == 1) raw(type.upperBounds[0]) else bad()
      else -> bad()
    }
    fun arg(type: java.lang.reflect.Type, i: Int): java.lang.reflect.Type {
      val inner = if (type is java.lang.reflect.WildcardType) type.upperBounds[0] else type
      if (inner !is java.lang.reflect.ParameterizedType) bad()
      return inner.actualTypeArguments[i]
    }
    /** 1 text, 2 a character, 3 a whole number, 4 and 5 a number with a fraction, 6 true or false. */
    fun kind(c: Class<*>): Int = when (c.name) {
      "java.lang.String" -> 1
      "char", "java.lang.Character" -> 2
      "long", "java.lang.Long", "int", "java.lang.Integer", "short", "java.lang.Short", "byte", "java.lang.Byte" -> 3
      "double", "java.lang.Double" -> 4
      "float", "java.lang.Float" -> 5
      "boolean", "java.lang.Boolean" -> 6
      else -> 0
    }
    fun library(x: Any): Boolean = x.javaClass.name.startsWith("java.util.") || x.javaClass.name.startsWith("kotlin.collections.")
    /** The fields that make an object of the program, from its first class down. */
    fun fields(c: Class<*>): java.util.ArrayList<java.lang.reflect.Field> {
      val out = java.util.ArrayList<java.lang.reflect.Field>()
      val names = java.util.HashSet<String>()
      var k: Class<*>? = c
      while (k != null && k.name != "java.lang.Object") {
        if (k.classLoader == null || k.typeParameters.isNotEmpty() || k.name.startsWith("kotlin.")) bad()
        for (f in k.declaredFields) {
          if (java.lang.reflect.Modifier.isStatic(f.modifiers)) {
            // An "object" is one value for the whole program: a second one would not be it.
            if (f.name == "INSTANCE") bad()
            continue
          }
          // An inner class carries its outer object, which is not data.
          if (f.isSynthetic || !names.add(f.name)) bad()
          f.isAccessible = true
          out.add(f)
        }
        k = k.superclass
      }
      if (k == null) bad()
      return out
    }
    fun text(s: String, limit: Int, out: StringBuilder) {
      if (s.length > limit) bad()
      out.append('"')
      for (c in s) {
        when {
          c == '"' || c == '\\' -> out.append('\\').append(c)
          c.code < 32 || c.isSurrogate() -> out.append("\\u").append((65536 + c.code).toString(16).substring(1))
          else -> out.append(c)
        }
      }
      out.append('"')
    }
    fun encode(x: Any?, type: java.lang.reflect.Type, input: Boolean, out: StringBuilder,
        seen: java.util.IdentityHashMap<Any, Boolean>, depth: Int) {
      val limit = if (input) LIMIT / 4 else LIMIT
      if (depth > 32 || out.length > limit) bad()
      val c = raw(type)
      val k = kind(c)
      if (x == null) {
        if (c.isPrimitive) bad()
        out.append("null")
      } else if (k == 1) text(x as String, limit, out)
      else if (k == 2) text(x.toString(), limit, out)
      else if (k == 3) {
        val n = (x as Number).toLong()
        if (n > SAFE || n < -SAFE) {
          if (input) bad()
          out.append('"').append(n).append('"')
        } else out.append(n)
      } else if (k == 4 || k == 5) {
        val d = (x as Number).toDouble()
        if (d.isNaN() || d.isInfinite()) bad()
        out.append(if (k == 5) x.toFloat().toString() else d.toString())
      } else if (k == 6) out.append(x as Boolean)
      else if (c.isEnum) {
        if (x.javaClass != c && x.javaClass.superclass != c) bad()
        text((x as Enum<*>).name, limit, out)
      } else {
        // One object reached twice would come back as two.
        if (seen.put(x, true) != null) bad()
        if (c.isArray) {
          val n = java.lang.reflect.Array.getLength(x)
          if (n > 300000 || x.javaClass != c) bad()
          out.append('[')
          for (i in 0 until n) {
            if (i > 0) out.append(',')
            encode(java.lang.reflect.Array.get(x, i), c.componentType, input, out, seen, depth + 1)
          }
          out.append(']')
        } else if (kotlin.collections.Map::class.java.isAssignableFrom(c)) {
          val map = x as kotlin.collections.Map<*, *>
          if (map.size > 300000 || !library(x)) bad()
          out.append('[')
          var first = true
          for (e in map.entries) {
            if (!first) out.append(',')
            first = false
            out.append('[')
            encode(e.key, arg(type, 0), input, out, seen, depth + 1)
            out.append(',')
            encode(e.value, arg(type, 1), input, out, seen, depth + 1)
            out.append(']')
          }
          out.append(']')
        } else if (kotlin.collections.Collection::class.java.isAssignableFrom(c)) {
          val items = x as kotlin.collections.Collection<*>
          if (items.size > 300000 || !library(x)) bad()
          out.append('[')
          var first = true
          for (item in items) {
            if (!first) out.append(',')
            first = false
            encode(item, arg(type, 0), input, out, seen, depth + 1)
          }
          out.append(']')
        } else {
          if (x.javaClass != c) bad()
          out.append('{')
          var first = true
          for (f in fields(c)) {
            if (!first) out.append(',')
            first = false
            text(f.name, limit, out)
            out.append(':')
            encode(f.get(x), f.genericType, input, out, seen, depth + 1)
          }
          out.append('}')
        }
        if (!input) seen.remove(x)
      }
      if (out.length > limit) bad()
    }`;

const writer = String.raw`
    @Volatile private var records = 0
    @Volatile private var attempts = 0
    fun claim(): Boolean {
      if (records >= 16 || attempts >= 64 || !busy.compareAndSet(false,true)) return false
      attempts++
      return true
    }
    fun capture(args: Array<Any?>, types: Array<java.lang.reflect.Type>): String? {
      return try {
        val s = all(args, types, true)
        if (s.toByteArray(Charsets.UTF_8).size <= LIMIT / 4) s else null
      } catch (e: Exception) { null }
    }
    fun save(before: String, value: Any?, after: Array<Any?>, types: Array<java.lang.reflect.Type>, ns: Long) {
      if (records >= 16) return
      try {
        append("{\"args\":" + before + ",\"value\":" + json(value, types[types.size - 1], false)
          + ",\"after\":" + all(after, types, false) + ",\"ns\":" + ns + "}")
        records++
      } catch (e: Exception) {}
    }`;

// A small JSON reader, then a walk that builds each value as its declared type.
const reader = String.raw`
    fun call(args: Array<Any?>, instance: Boolean): Any? {
      val rest = if (instance) args.copyOfRange(1, args.size) else args
      return target!!.invoke(if (instance) args[0] else null, *rest)
    }
    fun read(line: String, types: Array<java.lang.reflect.Type>): Array<Any?> {
      val p = Reader(line)
      val items = list(p.value(0))
      if (p.pos != line.length || items.size != types.size - 1) bad()
      val out = arrayOfNulls<Any?>(items.size)
      for (i in out.indices) out[i] = build(items[i], types[i], 0)
      // What cannot be written again as input is not a case.
      all(out, types, true)
      if (types.size - 1 > target!!.parameterCount && out[0] == null) bad()
      return out
    }
    class Reader(val line: String) {
      var pos = 0
      init { if (line.toByteArray(Charsets.UTF_8).size > LIMIT / 4) bad() }
      fun peek(): Char = line[pos]
      fun take(c: Char) { if (line[pos++] != c) bad() }
      /** null, Boolean, String, a number as its own text in a StringBuilder, a list or a map. */
      fun value(depth: Int): Any? {
        if (depth > 80) bad()
        val c = peek()
        if (c == '[') {
          pos++
          val out = java.util.ArrayList<Any?>()
          while (peek() != ']') {
            if (!out.isEmpty()) take(',')
            if (out.size >= 300000) bad()
            out.add(value(depth + 1))
          }
          pos++
          return out
        }
        if (c == '{') {
          pos++
          val out = java.util.LinkedHashMap<String, Any?>()
          while (peek() != '}') {
            if (!out.isEmpty()) take(',')
            val key = string()
            take(':')
            if (out.containsKey(key)) bad()
            out.put(key, value(depth + 1))
          }
          pos++
          return out
        }
        if (c == '"') return string()
        if (line.startsWith("true", pos)) { pos += 4; return true }
        if (line.startsWith("false", pos)) { pos += 5; return false }
        if (line.startsWith("null", pos)) { pos += 4; return null }
        val start = pos
        while (pos < line.length && "+-.eE0123456789".indexOf(line[pos]) >= 0) pos++
        if (pos == start) bad()
        return StringBuilder(line.substring(start, pos))
      }
      fun string(): String {
        take('"')
        val value = StringBuilder()
        while (peek() != '"') {
          var c = line[pos++]
          if (c.code < 32) bad()
          if (c == '\\') {
            val esc = line[pos++]
            if (esc == 'u') {
              var n = 0
              kotlin.repeat(4) {
                val hex = line[pos++]
                if (hex.code > 127) bad()
                n = n * 16 + hex.digitToInt(16)
              }
              c = n.toChar()
            } else c = "\"\\/\b\u000c\n\r\t"["\"\\/bfnrt".indexOf(esc)]
          }
          value.append(c)
        }
        pos++
        return value.toString()
      }
    }
    fun whole(j: Any?): Long {
      if (j !is StringBuilder) bad()
      val n = j.toString().toLong()
      if (n < -SAFE || n > SAFE) bad()
      return n
    }
    fun list(j: Any?): kotlin.collections.List<*> = j as? kotlin.collections.List<*> ?: bad()
    @Suppress("UNCHECKED_CAST")
    fun build(j: Any?, type: java.lang.reflect.Type, depth: Int): Any? {
      if (depth > 32) bad()
      val c = raw(type)
      if (j == null) {
        if (c.isPrimitive) bad()
        return null
      }
      when (kind(c)) {
        1 -> return j as String
        2 -> {
          val s = j as String
          if (s.length != 1) bad()
          return s[0]
        }
        3 -> {
          val n = whole(j)
          return when (c.name) {
            "long", "java.lang.Long" -> n
            "int", "java.lang.Integer" -> java.lang.Math.toIntExact(n)
            "short", "java.lang.Short" -> if (n.toShort().toLong() == n) n.toShort() else bad()
            else -> if (n.toByte().toLong() == n) n.toByte() else bad()
          }
        }
        4, 5 -> {
          if (j !is StringBuilder) bad()
          val d = j.toString().toDouble()
          if (d.isNaN() || d.isInfinite()) bad()
          return if (kind(c) == 5) d.toFloat() else d
        }
        6 -> return j as Boolean
      }
      if (c.isEnum) {
        for (item in c.enumConstants) if ((item as Enum<*>).name == j) return item
        bad()
      }
      if (c.isArray) {
        val items = list(j)
        val out = java.lang.reflect.Array.newInstance(c.componentType, items.size)
        for (i in items.indices) java.lang.reflect.Array.set(out, i, build(items[i], c.componentType, depth + 1))
        return out
      }
      if (kotlin.collections.Map::class.java.isAssignableFrom(c)) {
        val out = (if (!c.isInterface) fresh(c)
          else if (java.util.SortedMap::class.java.isAssignableFrom(c)) java.util.TreeMap<Any?, Any?>()
          else java.util.LinkedHashMap<Any?, Any?>()) as kotlin.collections.MutableMap<Any?, Any?>
        for (pair in list(j)) {
          val two = list(pair)
          if (two.size != 2) bad()
          val key = build(two[0], arg(type, 0), depth + 1)
          if (out.containsKey(key)) bad()
          out.put(key, build(two[1], arg(type, 1), depth + 1))
        }
        return out
      }
      if (kotlin.collections.Collection::class.java.isAssignableFrom(c)) {
        val out = (if (!c.isInterface) fresh(c)
          else if (java.util.SortedSet::class.java.isAssignableFrom(c)) java.util.TreeSet<Any?>()
          else if (kotlin.collections.Set::class.java.isAssignableFrom(c)) java.util.LinkedHashSet<Any?>()
          else if (java.util.Queue::class.java.isAssignableFrom(c)) java.util.ArrayDeque<Any?>()
          else java.util.ArrayList<Any?>()) as kotlin.collections.MutableCollection<Any?>
        val items = list(j)
        for (item in items) out.add(build(item, arg(type, 0), depth + 1))
        if (out.size != items.size) bad()
        return out
      }
      val given = j as? kotlin.collections.Map<*, *> ?: bad()
      val parts = fields(c)
      if (given.size != parts.size) bad()
      for (f in parts) if (!given.containsKey(f.name)) bad()
      // A class is made without running its constructor, then filled property by property.
      val factory = Class.forName("sun.reflect.ReflectionFactory")
      val maker = factory.getMethod("getReflectionFactory").invoke(null)
      val empty = factory
        .getMethod("newConstructorForSerialization", Class::class.java, java.lang.reflect.Constructor::class.java)
        .invoke(maker, c, Any::class.java.getDeclaredConstructor()) as java.lang.reflect.Constructor<*>
      val out = empty.newInstance()
      for (f in parts) f.set(out, build(given[f.name], f.genericType, depth + 1))
      return out
    }
    fun fresh(c: Class<*>): Any {
      if (!c.name.startsWith("java.util.") && !c.name.startsWith("kotlin.collections.")) bad()
      return c.getDeclaredConstructor().newInstance()
    }`;
