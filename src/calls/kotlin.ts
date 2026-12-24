import { declarations, instrument } from './kotlin/rich.js';
import { managed, type Method } from './managed/adapter.js';
import type { Adapter } from './types.js';

const simple = managed('kotlin', (method, mode) => ({
  entry: mode === 'record' ? record(method) : replay(method),
  helper: `private object __faCalls {
    val busy = java.util.concurrent.atomic.AtomicBoolean()
    const val OUTPUT_LIMIT = ${mode === 'record' ? 8 : 32} * 1024 * 1024
    ${codec}
    ${mode === 'record' ? writer : reader}
  }`,
}));

// Top-level functions over numbers, text and their lists keep the strict reader.
// Methods of a class, and what takes the program's own types, go to the reader that walks them.
export const kotlin: Adapter = {
  languages: simple.languages,
  discover(text, file, root) {
    const plain = simple.discover(text, file, root);
    if (!file.toLowerCase().endsWith('.kt')) return plain;
    const taken = new Set(plain.map((b) => b.name));
    return [
      ...plain,
      ...declarations(text).flatMap((d) => (taken.has(d.binding.name) ? [] : [d.binding])),
    ].sort((a, b) => a.line - b.line);
  },
  instrument(text, file, target, mode, inline, root) {
    const done = simple.instrument(text, file, target, mode, inline, root);
    if (done !== undefined || target.parameterLengths || !file.toLowerCase().endsWith('.kt')) return done;
    const d = declarations(text).find(
      ({ binding: b }) =>
        b.name === target.name &&
        b.line === target.line &&
        b.signature === target.signature &&
        b.parameters.join() === target.parameters.join(),
    );
    return d && instrument(text, d, mode);
  },
};

function record({ binding, params }: Method) {
  const args = params.map((p) => p.name).join(', ');
  return `if (__faCalls.claim()) {
    try {
      val __faCallsArgs = kotlin.arrayOf<Any?>(${args})
      val __faCallsBefore = __faCalls.capture(__faCallsArgs)
      if (__faCallsBefore != null) {
        val __faCallsTime = java.lang.System.nanoTime()
        val __faCallsValue = ${binding.name}(${args})
        __faCalls.save(__faCallsBefore, __faCallsValue, __faCallsArgs, java.lang.System.nanoTime() - __faCallsTime)
        return __faCallsValue
      }
    } finally { __faCalls.busy.set(false) }
  }`;
}

const read: Record<string, string> = {
  Int: 'integer()',
  Long: 'number()',
  Boolean: 'bool()',
  String: 'string()',
  IntArray: 'list { integer() }.toIntArray()',
  LongArray: 'list { number() }.toLongArray()',
  'Array<String>': 'list { string() }.toTypedArray()',
  'List<String>': 'list { string() }',
  'List<Int>': 'list { integer() }',
};

function replay({ binding, params }: Method) {
  const args = params.map((_, i) => '__faCallsArg' + i).join(', ');
  const declarations = params
    .map(
      ({ type }, i) =>
        `__faCallsParser.take('${i ? ',' : '['}')
        val __faCallsArg${i}: ${type} = __faCallsParser.${read[type]}`,
    )
    .join('\n        ');
  return String.raw`if (__faCalls.busy.compareAndSet(false,true)) {
    val __faCallsExit = try {
      java.nio.file.Files.newBufferedReader(java.nio.file.Paths.get(java.lang.System.getenv("FAST_ANYTHING_INPUT"))).useLines { __faCallsLines ->
        for (__faCallsLine in __faCallsLines) {
          val __faCallsParser = __faCalls.Reader(__faCallsLine)
          ${declarations || "__faCallsParser.take('[')"}
          __faCallsParser.take(']')
          kotlin.require(__faCallsParser.pos == __faCallsLine.length)
          val __faCallsValue = ${binding.name}(${args})
          __faCalls.append("{\"value\":" + __faCalls.json(__faCallsValue, false)
            + ",\"after\":" + __faCalls.json(kotlin.arrayOf<Any?>(${args}), false) + "}")
        }
      }
      0
    } catch (__faCallsError: Throwable) { 2 }
    kotlin.system.exitProcess(__faCallsExit)
  }`;
}

const codec = String.raw`
    const val SAFE = 9007199254740991L
    const val LIMIT = 8 * 1024 * 1024
    fun append(row: String) {
      val file = java.io.File(java.lang.System.getenv("FAST_ANYTHING_OUTPUT"))
      val bytes = (row + "\n").toByteArray(Charsets.UTF_8)
      kotlin.require(file.length() + bytes.size <= OUTPUT_LIMIT)
      file.appendBytes(bytes)
    }
    fun json(x: Any?, input: Boolean): String {
      val out = StringBuilder()
      encode(x, input, out, 0)
      return out.toString()
    }
    private fun encode(x: Any?, input: Boolean, out: StringBuilder, depth: Int) {
      val limit = if (input) LIMIT / 4 else LIMIT
      kotlin.require(depth <= 3)
      when (x) {
        null, Unit -> {
          kotlin.require(!input)
          out.append("null")
        }
        is String -> {
          kotlin.require(x.length <= limit)
          out.append('"')
          for (c in x) {
            when {
              c == '"' || c == '\\' -> out.append('\\').append(c)
              c.code < 32 || c.isSurrogate() -> out.append("\\u").append((65536 + c.code).toString(16).substring(1))
              else -> out.append(c)
            }
            kotlin.require(out.length <= limit)
          }
          out.append('"')
        }
        is Long -> if (x in -SAFE..SAFE) out.append(x) else {
          kotlin.require(!input)
          out.append('"').append(x).append('"')
        }
        is Int, is Boolean -> out.append(x)
        else -> {
          val items = when (x) {
            is List<*> -> x
            is IntArray -> x.asList()
            is LongArray -> x.asList()
            is Array<*> -> x.asList()
            else -> throw IllegalArgumentException()
          }
          kotlin.require(items.size <= 300000)
          out.append('[')
          for ((i, item) in items.withIndex()) {
            if (i > 0) out.append(',')
            encode(item, input, out, depth + 1)
          }
          out.append(']')
        }
      }
      kotlin.require(out.length <= limit)
    }`;

const writer = String.raw`
    @Volatile private var records = 0
    @Volatile private var attempts = 0
    fun claim(): Boolean {
      if (records >= 16 || attempts >= 64 || !busy.compareAndSet(false,true)) return false
      attempts++
      return true
    }
    fun capture(args: Array<Any?>): String? {
      return try {
        for ((i, x) in args.withIndex()) {
          if (x is Array<*> || x is LongArray || x is IntArray || x is List<*>)
            for (j in 0 until i) if (x === args[j]) return null
        }
        val s = json(args,true)
        if (s.toByteArray(Charsets.UTF_8).size <= LIMIT / 4) s else null
      } catch (e: Exception) { null }
    }
    fun save(before: String, value: Any?, after: Array<Any?>, ns: Long) {
      if (records >= 16) return
      try {
        append("{\"args\":" + before + ",\"value\":" + json(value,false) + ",\"after\":" + json(after,false) + ",\"ns\":" + ns + "}")
        records++
      } catch (e: Exception) {}
    }`;

const reader = String.raw`
    class Reader(val line: String) {
      var pos = 0
      init { kotlin.require(line.toByteArray(Charsets.UTF_8).size <= LIMIT / 4) }
      fun peek(): Char = line[pos]
      fun take(c: Char) { kotlin.require(line[pos++] == c) }
      fun bool(): Boolean {
        if (line.startsWith("true",pos)) { pos += 4; return true }
        if (line.startsWith("false",pos)) { pos += 5; return false }
        throw IllegalArgumentException()
      }
      fun number(): Long {
        val start = pos
        if (peek() == '-') pos++
        if (peek() == '0') pos++
        else while (peek() in '0'..'9') pos++
        val n = line.substring(start,pos).toLong()
        kotlin.require(n in -SAFE..SAFE)
        return n
      }
      fun integer(): Int = java.lang.Math.toIntExact(number())
      fun string(): String {
        take('"')
        val value = StringBuilder()
        while (peek() != '"') {
          var c = line[pos++]
          kotlin.require(c.code >= 32)
          if (c == '\\') {
            val esc = line[pos++]
            if (esc == 'u') {
              var n = 0
              kotlin.repeat(4) {
                val hex = line[pos++]
                kotlin.require(hex.code <= 127)
                n = n*16 + hex.digitToInt(16)
              }
              c = n.toChar()
            } else c = "\"\\/\b\u000c\n\r\t"["\"\\/bfnrt".indexOf(esc)]
          }
          value.append(c)
        }
        pos++
        return value.toString()
      }
      fun <T> list(item: Reader.() -> T): List<T> {
        take('[')
        val a = mutableListOf<T>()
        while (peek() != ']') {
          kotlin.require(a.size < 300000)
          if (a.isNotEmpty()) take(',')
          a.add(item())
        }
        pos++
        return a
      }
    }`;
