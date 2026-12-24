import { declarations, instrument } from './csharp/rich.js';
import { managed, type Method } from './managed/adapter.js';
import type { Adapter } from './types.js';

const simple = managed('csharp', (method, mode) => ({
  entry: mode === 'record' ? record(method) : replay(method),
  helper: `${method.topLevel ? 'internal' : 'private'} static class __faCalls {
    public static int Busy;
    const int OutputLimit = ${mode === 'record' ? 8 : 32} * 1024 * 1024;
    ${codec}
    ${mode === 'record' ? writer : ''}
  }`,
}));

// Static methods over numbers, text and their arrays keep the strict reader.
// Everything else it leaves out goes to the reader that walks the project's types.
export const csharp: Adapter = {
  languages: simple.languages,
  discover(text, file, root) {
    const plain = simple.discover(text, file, root);
    if (!file.toLowerCase().endsWith('.cs')) return plain;
    const taken = new Set(plain.map((b) => b.name));
    return [
      ...plain,
      ...declarations(text).flatMap((d) => (taken.has(d.binding.name) ? [] : [d.binding])),
    ].sort((a, b) => a.line - b.line);
  },
  instrument(text, file, target, mode, inline, root) {
    const done = simple.instrument(text, file, target, mode, inline, root);
    if (done !== undefined || !file.toLowerCase().endsWith('.cs') || target.parameterLengths) return done;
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

function record({ binding, params, unit }: Method) {
  const args = params.map((p) => p.name).join(', ');
  return `if (__faCalls.Claim()) {
    try {
      object[] __faCallsArgs = new object[]{${args}};
      string __faCallsBefore = __faCalls.Capture(__faCallsArgs);
      if (__faCallsBefore != null) {
        long __faCallsTime = global::System.Diagnostics.Stopwatch.GetTimestamp();
        ${unit ? '' : 'var __faCallsValue = '}${binding.name}(${args});
        __faCalls.Save(__faCallsBefore, ${unit ? 'null!' : '__faCallsValue!'}, __faCallsArgs, global::System.Diagnostics.Stopwatch.GetTimestamp() - __faCallsTime);
        return${unit ? '' : ' __faCallsValue'};
      }
    } finally { global::System.Threading.Interlocked.Exchange(ref __faCalls.Busy, 0); }
  }`;
}

function replay({ binding, params, unit }: Method) {
  const args = params.map((_, i) => '__faCallsArg' + i).join(', ');
  const declarations = params
    .map(
      ({ type }, i) =>
        `${type} __faCallsArg${i} = global::System.Text.Json.JsonSerializer.Deserialize<${type}>(__faCallsRoot[${i}].GetRawText())!;`,
    )
    .join('\n        ');
  return String.raw`if (global::System.Threading.Interlocked.CompareExchange(ref __faCalls.Busy, 1, 0) == 0) {
    try {
      foreach (string __faCallsLine in global::System.IO.File.ReadLines(global::System.Environment.GetEnvironmentVariable("FAST_ANYTHING_INPUT")!, __faCalls.Utf8)) {
        if (__faCalls.Utf8.GetByteCount(__faCallsLine) > __faCalls.Limit / 4) throw new global::System.FormatException();
        using var __faCallsDoc = global::System.Text.Json.JsonDocument.Parse(__faCallsLine);
        var __faCallsRoot = __faCallsDoc.RootElement;
        if (__faCallsRoot.GetArrayLength() != ${params.length}) throw new global::System.FormatException();
        ${declarations}
        object[] __faCallsArgs = new object[]{${args}};
        __faCalls.Json(__faCallsArgs, true);
        ${unit ? '' : 'var __faCallsValue = '}${binding.name}(${args});
        __faCalls.Append("{\"value\":" + __faCalls.Json(${unit ? 'null!' : '__faCallsValue!'}, false)
           + ",\"after\":" + __faCalls.Json(__faCallsArgs, false) + "}");
      }
    } catch (global::System.Exception) { global::System.Environment.Exit(2); }
    global::System.Environment.Exit(0);
  }`;
}

// Utf8JsonWriter handles escaping and invariant formatting. Emit wide integers
// as strings only on output, including individual elements of returned arrays.
const codec = String.raw`
    public const int Limit = 8 * 1024 * 1024;
    public static readonly global::System.Text.UTF8Encoding Utf8 = new global::System.Text.UTF8Encoding(false, true);
    public static void Append(string row) {
      string path = global::System.Environment.GetEnvironmentVariable("FAST_ANYTHING_OUTPUT")!;
      var file = new global::System.IO.FileInfo(path);
      if ((file.Exists ? file.Length : 0) + Utf8.GetByteCount(row) + 1 > OutputLimit) throw new global::System.FormatException();
      global::System.IO.File.AppendAllText(path, row + "\n", Utf8);
    }
    public static string Json(object x, bool input) {
      using var bytes = new global::System.IO.MemoryStream();
      using var writer = new global::System.Text.Json.Utf8JsonWriter(bytes);
      Encode(writer, x, input);
      writer.Flush();
      return Utf8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length);
    }
    static void Encode(global::System.Text.Json.Utf8JsonWriter w, object x, bool input) {
      const long safe = 9007199254740991L;
      int limit = input ? Limit / 4 : Limit;
      switch (x) {
        case null when !input: w.WriteNullValue(); break;
        case int i: w.WriteNumberValue(i); break;
        case uint u: w.WriteNumberValue(u); break;
        case long n when n >= -safe && n <= safe: w.WriteNumberValue(n); break;
        case ulong m when m <= (ulong)safe: w.WriteNumberValue(m); break;
        case long _ when !input:
        case ulong _ when !input:
          w.WriteStringValue(global::System.Convert.ToString(x, global::System.Globalization.CultureInfo.InvariantCulture)); break;
        case string s when s.Length <= limit && Utf8.GetByteCount(s) <= limit:
          w.WriteStringValue(s); break;
        case bool b: w.WriteBooleanValue(b); break;
        case global::System.Array a when a.Length <= 300000:
          w.WriteStartArray();
          foreach (var item in a) Encode(w, item!, input);
          w.WriteEndArray();
          break;
        default: throw new global::System.FormatException();
      }
      if (w.BytesCommitted + w.BytesPending > limit) throw new global::System.FormatException();
    }`;

const writer = String.raw`
    static volatile int records, attempts;
    public static bool Claim() {
      if (records >= 16 || attempts >= 64 || global::System.Threading.Interlocked.CompareExchange(ref Busy, 1, 0) != 0) return false;
      attempts++;
      return true;
    }
    public static string Capture(object[] args) {
      try {
        for (int i=0; i<args.Length; i++) if (args[i] is global::System.Array)
          for (int j=0; j<i; j++) if (object.ReferenceEquals(args[i],args[j])) return null!;
        return Json(args, true);
      } catch (global::System.Exception) { return null!; }
    }
    public static void Save(string before, object value, object[] after, long ticks) {
      if (records >= 16) return;
      try {
        long ns = (long)(ticks * 1.0e9 / global::System.Diagnostics.Stopwatch.Frequency);
        Append("{\"args\":" + before + ",\"value\":" + Json(value,false) + ",\"after\":" + Json(after,false) + ",\"ns\":" + ns.ToString(global::System.Globalization.CultureInfo.InvariantCulture) + "}");
        records++;
      } catch (global::System.Exception) {}
    }`;
