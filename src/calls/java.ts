import { declarations, instrument } from './java/rich.js';
import { managed, type Method } from './managed/adapter.js';
import type { Adapter } from './types.js';

const simple = managed('java', (method, mode) => ({
  entry: mode === 'record' ? record(method) : replay(method),
  helper: `private static final class __faCalls {
    static final java.util.concurrent.atomic.AtomicBoolean busy = new java.util.concurrent.atomic.AtomicBoolean();
    static final int OUTPUT_LIMIT = ${mode === 'record' ? 8 : 32} * 1024 * 1024;
    ${codec}
    ${mode === 'record' ? writer : reader}
  }`,
}));

// Static methods over numbers, text and their arrays keep the strict reader.
// Everything else it leaves out goes to the reader that walks the program's types.
export const java: Adapter = {
  languages: simple.languages,
  discover(text, file, root) {
    const plain = simple.discover(text, file, root);
    const taken = new Set(plain.map((b) => b.name));
    return [
      ...plain,
      ...declarations(text).flatMap((d) => (taken.has(d.binding.name) ? [] : [d.binding])),
    ].sort((a, b) => a.line - b.line);
  },
  instrument(text, file, target, mode, inline, root) {
    const done = simple.instrument(text, file, target, mode, inline, root);
    if (done !== undefined || target.parameterLengths) return done;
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

function record({ binding, params, unit, result }: Method) {
  const args = params.map((p) => p.name).join(', ');
  return `if (__faCalls.claim()) {
    try {
      Object[] __faCallsArgs = new Object[]{${args}};
      String __faCallsBefore = __faCalls.capture(__faCallsArgs);
      if (__faCallsBefore != null) {
        long __faCallsTime = java.lang.System.nanoTime();
        ${unit ? '' : result + ' __faCallsValue = '}${binding.name}(${args});
        __faCalls.save(__faCallsBefore, ${unit ? 'null' : '__faCallsValue'}, __faCallsArgs, java.lang.System.nanoTime() - __faCallsTime);
        return${unit ? '' : ' __faCallsValue'};
      }
    } finally { __faCalls.busy.set(false); }
  }`;
}

const read: Record<string, string> = {
  int: 'integer()',
  long: 'number()',
  boolean: 'bool()',
  String: 'string()',
  'int[]': 'ints()',
  'long[]': 'longs()',
  'String[]': 'strings()',
};

function replay({ binding, params, unit }: Method) {
  const args = params.map((_, i) => '__faCallsArg' + i).join(', ');
  const declarations = params
    .map(
      ({ type }, i) =>
        `__faCallsParser.take('${i ? ',' : '['}');
      ${type} __faCallsArg${i} = __faCallsParser.${read[type]};`,
    )
    .join('\n      ');
  return String.raw`if (__faCalls.busy.compareAndSet(false,true)) {
    try (java.io.BufferedReader __faCallsIn = java.nio.file.Files.newBufferedReader(
        java.nio.file.Paths.get(java.lang.System.getenv("FAST_ANYTHING_INPUT")))) {
      String __faCallsLine;
      while ((__faCallsLine = __faCallsIn.readLine()) != null) {
        __faCalls __faCallsParser = new __faCalls(__faCallsLine);
        ${declarations || "__faCallsParser.take('[');"}
        __faCallsParser.take(']');
        if (__faCallsParser.pos != __faCallsLine.length()) throw new IllegalArgumentException();
        ${unit ? '' : 'Object __faCallsValue = '}${binding.name}(${args});
        __faCalls.append("{\"value\":" + __faCalls.json(${unit ? 'null' : '__faCallsValue'}, false)
           + ",\"after\":" + __faCalls.json(new Object[]{${args}}, false) + "}");
      }
    } catch (Throwable __faCallsError) { java.lang.System.exit(2); }
    java.lang.System.exit(0);
  }`;
}

const codec = String.raw`
    static final long SAFE = 9007199254740991L;
    static final int LIMIT = 8 * 1024 * 1024;
    static void append(String row) throws java.io.IOException {
      java.io.File file = new java.io.File(java.lang.System.getenv("FAST_ANYTHING_OUTPUT"));
      byte[] bytes = (row + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8);
      if (file.length() + bytes.length > OUTPUT_LIMIT) throw new IllegalArgumentException();
      java.nio.file.Files.write(file.toPath(), bytes, java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
    }
    static String json(Object x, boolean input) {
      StringBuilder out = new StringBuilder();
      encode(x, input, out);
      return out.toString();
    }
    static void encode(Object x, boolean input, StringBuilder out) {
      int limit = input ? LIMIT / 4 : LIMIT;
      if (x == null) {
        if (input) throw new IllegalArgumentException();
        out.append("null");
      } else if (x instanceof String) {
        String s = (String)x;
        if (s.length() > limit) throw new IllegalArgumentException();
        out.append('"');
        for (int i=0; i<s.length(); i++) {
          char c = s.charAt(i);
          if (c == '"' || c == '\\') out.append('\\').append(c);
          else if (c < 32 || Character.isSurrogate(c)) {
            out.append("\\u").append(Integer.toHexString(c + 65536), 1, 5);
          } else out.append(c);
          if (out.length() > limit) throw new IllegalArgumentException();
        }
        out.append('"');
      } else if (x instanceof Long && ((Long)x > SAFE || (Long)x < -SAFE)) {
        if (input) throw new IllegalArgumentException();
        out.append('"').append(x).append('"');
      } else if (x instanceof Integer || x instanceof Long || x instanceof Boolean) out.append(x);
      else if (x.getClass().isArray()) {
        int n = java.lang.reflect.Array.getLength(x);
        if (n > 300000) throw new IllegalArgumentException();
        out.append('[');
        for (int i=0; i<n; i++) {
          if (i > 0) out.append(',');
          encode(java.lang.reflect.Array.get(x,i),input,out);
        }
        out.append(']');
      } else throw new IllegalArgumentException();
      if (out.length() > limit) throw new IllegalArgumentException();
    }`;

const writer = String.raw`
    static volatile int records, attempts;
    static boolean claim() {
      if (records >= 16 || attempts >= 64 || !busy.compareAndSet(false,true)) return false;
      attempts++;
      return true;
    }
    static String capture(Object[] args) {
      try {
        for (int i=0; i<args.length; i++) if (args[i] != null && args[i].getClass().isArray())
          for (int j=0; j<i; j++) if (args[i] == args[j]) return null;
        String s = json(args,true);
        return s.getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= LIMIT/4 ? s : null;
      } catch (RuntimeException e) { return null; }
    }
    static void save(String before, Object value, Object[] after, long ns) {
      if (records >= 16) return;
      try {
        append("{\"args\":" + before + ",\"value\":" + json(value,false) + ",\"after\":" + json(after,false) + ",\"ns\":" + ns + "}");
        records++;
      } catch (Exception ignored) {}
    }`;

// Type-directed JSON reader for the compact arrays emitted by the coordinator.
// Parse integer tokens in base 10 before checking the destination width.
const reader = String.raw`
    final String line;
    int pos;
    __faCalls(String s) {
      if (s.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > LIMIT/4) throw new IllegalArgumentException();
      line = s;
    }
    char peek() { return line.charAt(pos); }
    void take(char c) { if (line.charAt(pos++) != c) throw new IllegalArgumentException(); }
    boolean bool() {
      if (line.startsWith("true",pos)) { pos += 4; return true; }
      if (line.startsWith("false",pos)) { pos += 5; return false; }
      throw new IllegalArgumentException();
    }
    long number() {
      int start = pos;
      if (peek() == '-') pos++;
      if (peek() == '0') pos++;
      else while (peek() >= '0' && peek() <= '9') pos++;
      long n = Long.parseLong(line.substring(start,pos));
      if (n < -SAFE || n > SAFE) throw new IllegalArgumentException();
      return n;
    }
    int integer() { return Math.toIntExact(number()); }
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
    ${['int', 'long', 'String']
      .map(
        (type) => `
    ${type}[] ${read[type + '[]']} {
      take('[');
      ${type}[] a = new ${type}[8];
      int n=0;
      while (peek() != ']') {
        if (n >= 300000) throw new IllegalArgumentException();
        if (n > 0) take(',');
        if (n == a.length) a = java.util.Arrays.copyOf(a,n*2);
        a[n++] = ${read[type]};
      }
      pos++;
      return java.util.Arrays.copyOf(a,n);
    }`,
      )
      .join('')}
`;
