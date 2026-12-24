// C# methods the shared managed reader leaves out: instance methods, and static
// ones whose parameters or result are the project's own classes, records,
// structs, enums, lists, sets and dictionaries. The probe walks values by
// reflection, so the source only has to name the types.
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
  expression?: string;
};

const identifier = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;
const modifiers = new Set(['public', 'private', 'protected', 'internal', 'static', 'sealed', 'new']);
// Words that can stand right before `Name(` without being its return type.
const keywords = new Set([
  ...modifiers,
  ...'abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach goto if implicit in interface is lock namespace operator out override params partial readonly record ref return sizeof stackalloc struct switch this throw try typeof unchecked unsafe using virtual volatile when where while yield'.split(
    ' ',
  ),
]);
const exact: Record<string, Shape> = {
  int: 'int',
  long: 'int',
  uint: 'uint',
  ulong: 'uint',
  bool: 'bool',
  string: 'string',
  double: 'float',
  'int[]': 'ints',
  'long[]': 'ints',
  'uint[]': 'uints',
  'ulong[]': 'uints',
  'string[]': 'strings',
};
// Values that cannot be captured as data and built again.
const refused =
  /\b(?:Task|ValueTask|IAsyncEnumerable|IEnumerator|Span|ReadOnlySpan|Memory|ReadOnlyMemory|Stream|Action|Func|Delegate|Type|CancellationToken|IQueryable|dynamic|object|Object|IntPtr|UIntPtr|nint|nuint)\b|[*&]/;

/** Where the type that ends at token `last` begins, or -1. */
function typeStart(t: Token[], last: number): number {
  let i = last;
  const word = (k: number) => t[k]?.word ?? '';
  for (;;) {
    while (word(i) === '?') i--;
    while (word(i) === ']') {
      const open = t[i]!.pair;
      // `int[]` and `int[,]` only: an attribute or an indexer is not a type.
      if (t.slice(open + 1, i).some((token) => token.word !== ',')) return -1;
      i = open - 1;
      while (word(i) === '?') i--;
    }
    if (word(i) === ')') {
      // A tuple: `(int, string)`.
      const open = t[i]!.pair;
      return i - open < 4 ? -1 : open;
    }
    if (word(i) === '>') {
      let depth = 0;
      let k = i;
      for (; k > i - 96 && k >= 0; k--) {
        const w = word(k);
        if (w === '>') depth++;
        else if (w === '<') {
          if (!--depth) break;
        } else if (!identifier.test(w) && !['.', ',', '?', '[', ']', '(', ')'].includes(w)) return -1;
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
    let stop = end;
    let level = 0;
    for (let k = first; k < end; k++) {
      const w = t[k]!.word;
      if (w === '<' || w === '(' || w === '[') level++;
      else if (w === '>' || w === ')' || w === ']') level--;
      else if (w === '=' && !level) {
        stop = k;
        break;
      }
    }
    if (['ref', 'out', 'in', 'params', 'this', 'scoped', '['].includes(t[first]!.word)) return false;
    const name = t[stop - 1]!.word;
    if (stop - first < 2 || !identifier.test(name) || keywords.has(name)) return false;
    if (typeStart(t, stop - 2) !== first) return false;
    const type = text.slice(t[first]!.start, t[stop - 2]!.end);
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
  const t = lex(text, 'csharp');
  if (!t) return [];
  const word = (i: number) => t[i]?.word ?? '';
  const names = new Map<string, number>();
  // The opening brace of every class that can hold a probe, with the class name.
  const owners = new Map<number, string>();
  const spaces = new Set<number>();
  const found: Rich[] = [];
  for (let i = 0; i < t.length; i++) {
    const { word: name, parent } = t[i]!;
    if (['class', 'record', 'namespace'].includes(name) && identifier.test(word(i + 1))) {
      const inside = parent === -1 || owners.has(parent) || spaces.has(parent);
      let j = i + 2;
      if (name === 'namespace') while (word(j) === '.') j += 2;
      const generic = word(j) === '<';
      while (j < i + 256 && word(j) && !['{', ';', '}'].includes(word(j)))
        j = word(j) === '(' ? t[j]!.pair + 1 : j + 1;
      if (word(j) === '{' && inside) {
        if (name === 'namespace') spaces.add(j);
        else if (!generic && !keywords.has(word(i + 1))) owners.set(j, word(i + 1));
      }
    }
    // A generic method of the same name is an overload too.
    if (identifier.test(name) && word(i + 1) === '<' && identifier.test(word(i + 2))) {
      let j = i + 2;
      while (j < i + 128 && (identifier.test(word(j)) || word(j) === ',')) j++;
      if (word(j) === '>' && word(j + 1) === '(') names.set(name, 2);
    }
    if (!identifier.test(name) || word(i + 1) !== '(') continue;
    const close = t[i + 1]!.pair;
    const next = word(close + 1);
    const prev = word(i - 1);
    if (
      ['{', '=>', 'where'].includes(next) ||
      (next === ';' && (identifier.test(prev) || [']', '>', '?'].includes(prev)) && !keywords.has(prev))
    )
      names.set(name, (names.get(name) ?? 0) + 1);
    const owner = owners.get(parent);
    if (!owner || name === owner || name.toLowerCase() === 'main' || close - i > 512) continue;
    if (next !== '{' && next !== '=>') continue;
    const first = typeStart(t, i - 1);
    if (first < 0) continue;
    let start = first;
    while (modifiers.has(word(start - 1))) start--;
    // Attributes in front of the method are part of it.
    let before = start - 1;
    while (word(before) === ']') before = t[before]!.pair - 1;
    if (![';', '{', '}'].includes(word(before))) continue;
    const result = text.slice(t[first]!.start, t[i - 1]!.end);
    const unit = result === 'void';
    if (!unit && refused.test(result)) continue;
    const params = parameters(t, text, i + 2, close);
    if (!params || params.some((p) => p.name === name)) continue;
    const instance = !t.slice(start, first).some((token) => token.word === 'static');
    const body = close + 1;
    const binding: Binding = {
      name,
      line: t[start]!.line,
      parameters: [
        ...(instance ? (['json'] as Shape[]) : []),
        ...params.map((p) => exact[p.type] ?? 'json'),
      ],
      signature:
        owner +
        '.' +
        t
          .slice(start, body)
          .map((token) => token.word)
          .join(' '),
    };
    const method = { binding, params, result, unit, owner, instance };
    const open = t[body]!;
    if (open.word === '{') {
      const inner = t.slice(body + 1, open.pair);
      // An iterator cannot return a value, and a local of the same name hides the method.
      if (inner.some((token) => token.word === 'yield')) continue;
      if (
        inner.some(
          (token, k) =>
            token.word === name && ['=', ';'].includes(word(body + k + 2)) && word(body + k) !== '.',
        )
      )
        continue;
      found.push({ ...method, open: open.start, end: t[open.pair]!.end });
    } else {
      let j = body + 1;
      while (word(j) && word(j) !== ';') {
        if (['(', '[', '{'].includes(word(j))) j = t[j]!.pair;
        j++;
      }
      if (j === body + 1 || word(j) !== ';' || word(body + 1) === 'throw') continue;
      found.push({
        ...method,
        open: open.start,
        end: t[j]!.end,
        expression: text.slice(open.end, t[j - 1]!.end),
      });
    }
  }
  return found.filter((d) => names.get(d.binding.name) === 1);
}

export function instrument(text: string, d: Rich, mode: ProbeMode): string {
  const original =
    d.expression === undefined
      ? text.slice(d.open + 1, d.end - 1)
      : (d.unit ? '' : 'return ') + d.expression + ';';
  const entry = mode === 'record' ? record(d) : replay(d);
  return (
    text.slice(0, d.open) +
    '{\n#pragma warning disable\n' +
    entry +
    '\n#pragma warning restore\n' +
    original +
    '\n}\n#nullable disable\n#pragma warning disable\n' +
    `private static class __faCalls {
    public static int Busy;
    const int OutputLimit = ${mode === 'record' ? 8 : 32} * 1024 * 1024;
    ${codec}
    ${mode === 'record' ? writer : ''}
  }` +
    '\n#pragma warning restore\n#nullable restore\n' +
    text.slice(d.end)
  );
}

const of = (type: string) => `__faCalls.Of<${type}>()`;
const kinds = (d: Rich) =>
  `new global::System.Type[]{${[...(d.instance ? [d.owner] : []), ...d.params.map((p) => p.type)].map(of).join(', ')}}`;

function record(d: Rich) {
  const args = d.params.map((p) => p.name).join(', ');
  const all = [...(d.instance ? ['this'] : []), ...d.params.map((p) => p.name)].join(', ');
  return `if (__faCalls.Claim()) {
    try {
      object[] __faCallsArgs = new object[]{${all}};
      global::System.Type[] __faCallsTypes = ${kinds(d)};
      string __faCallsBefore = __faCalls.Capture(__faCallsArgs, __faCallsTypes);
      if (__faCallsBefore != null) {
        long __faCallsTime = global::System.Diagnostics.Stopwatch.GetTimestamp();
        ${d.unit ? '' : 'var __faCallsValue = '}${d.binding.name}(${args});
        __faCalls.Save(__faCallsBefore, ${d.unit ? 'null' : '__faCallsValue'}, ${d.unit ? 'null' : of(d.result)}, __faCallsArgs, __faCallsTypes, global::System.Diagnostics.Stopwatch.GetTimestamp() - __faCallsTime);
        return${d.unit ? '' : ' __faCallsValue'};
      }
    } finally { global::System.Threading.Interlocked.Exchange(ref __faCalls.Busy, 0); }
  }`;
}

function replay(d: Rich) {
  const types = [...(d.instance ? [d.owner] : []), ...d.params.map((p) => p.type)];
  const names = types.map((_, i) => '__faCallsArg' + i);
  const declared = types
    .map((type, i) => `var ${names[i]} = (${type})__faCalls.Decode(__faCallsRoot[${i}], ${of(type)}, 0);`)
    .join('\n        ');
  const call = d.instance
    ? `${names[0]}.${d.binding.name}(${names.slice(1).join(', ')})`
    : `${d.binding.name}(${names.join(', ')})`;
  return String.raw`if (global::System.Threading.Interlocked.CompareExchange(ref __faCalls.Busy, 1, 0) == 0) {
    try {
      global::System.Type[] __faCallsTypes = ${kinds(d)};
      foreach (string __faCallsLine in global::System.IO.File.ReadLines(global::System.Environment.GetEnvironmentVariable("FAST_ANYTHING_INPUT"), __faCalls.Utf8)) {
        if (__faCalls.Utf8.GetByteCount(__faCallsLine) > __faCalls.Limit / 4) throw new global::System.FormatException();
        using var __faCallsDoc = global::System.Text.Json.JsonDocument.Parse(__faCallsLine);
        var __faCallsRoot = __faCallsDoc.RootElement;
        if (__faCallsRoot.GetArrayLength() != ${types.length}) throw new global::System.FormatException();
        ${declared}
        object[] __faCallsArgs = new object[]{${names.join(', ')}};
        __faCalls.Json(__faCallsArgs, __faCallsTypes, true);
        ${d.unit ? '' : 'var __faCallsValue = '}${call};
        __faCalls.Append("{\"value\":" + ${d.unit ? '"null"' : `__faCalls.One(__faCallsValue, ${of(d.result)})`}
           + ",\"after\":" + __faCalls.Json(__faCallsArgs, __faCallsTypes, false) + "}");
      }
    } catch (global::System.Exception) { global::System.Environment.Exit(2); }
    global::System.Environment.Exit(0);
  }`;
}

// Values are written by their declared type, field by field. A value whose
// runtime type is not the declared one, a delegate, a cycle, or an object
// reached twice in one set of arguments stops the capture: nothing is guessed.
// (\u0060 is the backtick of a generic type's name.)
const codec = String.raw`
    public const int Limit = 8 * 1024 * 1024;
    const int Items = 300000;
    const global::System.Reflection.BindingFlags Own = global::System.Reflection.BindingFlags.Instance | global::System.Reflection.BindingFlags.Public | global::System.Reflection.BindingFlags.NonPublic | global::System.Reflection.BindingFlags.DeclaredOnly;
    static readonly global::System.Globalization.CultureInfo Plain = global::System.Globalization.CultureInfo.InvariantCulture;
    public static readonly global::System.Text.UTF8Encoding Utf8 = new global::System.Text.UTF8Encoding(false, true);
    static readonly global::System.Collections.Generic.Dictionary<global::System.Type, global::System.Collections.Generic.KeyValuePair<string, global::System.Reflection.FieldInfo>[]> Known = new global::System.Collections.Generic.Dictionary<global::System.Type, global::System.Collections.Generic.KeyValuePair<string, global::System.Reflection.FieldInfo>[]>();
    sealed class Same : global::System.Collections.Generic.IEqualityComparer<object> {
      bool global::System.Collections.Generic.IEqualityComparer<object>.Equals(object a, object b) { return object.ReferenceEquals(a, b); }
      int global::System.Collections.Generic.IEqualityComparer<object>.GetHashCode(object o) { return global::System.Runtime.CompilerServices.RuntimeHelpers.GetHashCode(o); }
    }
    public static global::System.Type Of<T>() { return typeof(T); }
    public static void Append(string row) {
      string path = global::System.Environment.GetEnvironmentVariable("FAST_ANYTHING_OUTPUT");
      var file = new global::System.IO.FileInfo(path);
      if ((file.Exists ? file.Length : 0) + Utf8.GetByteCount(row) + 1 > OutputLimit) throw new global::System.FormatException();
      global::System.IO.File.AppendAllText(path, row + "\n", Utf8);
    }
    public static string Json(object[] values, global::System.Type[] types, bool input) {
      using var bytes = new global::System.IO.MemoryStream();
      using var writer = new global::System.Text.Json.Utf8JsonWriter(bytes);
      var seen = new global::System.Collections.Generic.HashSet<object>(new Same());
      writer.WriteStartArray();
      for (int i = 0; i < values.Length; i++) Encode(writer, values[i], types[i], input, seen, 0);
      writer.WriteEndArray();
      writer.Flush();
      return Utf8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length);
    }
    public static string One(object value, global::System.Type type) {
      using var bytes = new global::System.IO.MemoryStream();
      using var writer = new global::System.Text.Json.Utf8JsonWriter(bytes);
      Encode(writer, value, type, false, new global::System.Collections.Generic.HashSet<object>(new Same()), 0);
      writer.Flush();
      return Utf8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length);
    }
    static bool Library(global::System.Type t) {
      string space = t.Namespace ?? "";
      return space == "System" || space.StartsWith("System.") || space.StartsWith("Microsoft.");
    }
    // A class, record or struct of the project (or a tuple): written as its fields.
    static bool Walk(global::System.Type t) {
      if (t.IsPrimitive || t.IsPointer || t.IsInterface || t.IsAbstract || t.IsArray || t.IsEnum || t.ContainsGenericParameters) return false;
      if (typeof(global::System.Delegate).IsAssignableFrom(t)) return false;
      string name = t.FullName ?? "";
      if (name.StartsWith("System.ValueTuple\u0060") || name.StartsWith("System.Tuple\u0060") || name.StartsWith("System.Collections.Generic.KeyValuePair\u0060")) return true;
      for (var at = t; at != null && at != typeof(object) && at != typeof(global::System.ValueType); at = at.BaseType)
        if (Library(at)) return false;
      return true;
    }
    static global::System.Collections.Generic.KeyValuePair<string, global::System.Reflection.FieldInfo>[] Fields(global::System.Type t) {
      global::System.Collections.Generic.KeyValuePair<string, global::System.Reflection.FieldInfo>[] found;
      if (Known.TryGetValue(t, out found)) return found;
      var chain = new global::System.Collections.Generic.List<global::System.Type>();
      for (var at = t; at != null && at != typeof(object) && at != typeof(global::System.ValueType); at = at.BaseType) chain.Insert(0, at);
      var list = new global::System.Collections.Generic.List<global::System.Collections.Generic.KeyValuePair<string, global::System.Reflection.FieldInfo>>();
      var names = new global::System.Collections.Generic.HashSet<string>();
      foreach (var at in chain) {
        var own = at.GetFields(Own);
        global::System.Array.Sort(own, (a, b) => a.MetadataToken.CompareTo(b.MetadataToken));
        foreach (var field in own) {
          string name = field.Name;
          int close = name.IndexOf(">k__BackingField");
          if (name.StartsWith("<") && close > 1) name = name.Substring(1, close - 1);
          if (!names.Add(name) || field.FieldType.IsPointer) throw new global::System.FormatException();
          list.Add(new global::System.Collections.Generic.KeyValuePair<string, global::System.Reflection.FieldInfo>(name, field));
        }
      }
      found = list.ToArray();
      Known[t] = found;
      return found;
    }
    static bool Is(global::System.Type t, string name) { return t.IsGenericType && t.GetGenericTypeDefinition().FullName == "System.Collections.Generic." + name; }
    static bool Listed(global::System.Type t) { return Is(t, "IEnumerable\u00601") || Is(t, "ICollection\u00601") || Is(t, "IList\u00601") || Is(t, "IReadOnlyList\u00601") || Is(t, "IReadOnlyCollection\u00601"); }
    static bool Mapped(global::System.Type t) { return Is(t, "IDictionary\u00602") || Is(t, "IReadOnlyDictionary\u00602"); }
    static bool Grouped(global::System.Type t) { return Is(t, "ISet\u00601") || Is(t, "IReadOnlySet\u00601"); }
    // The concrete type a declared collection interface is built as.
    static global::System.Type Built(global::System.Type t) {
      var args = t.IsGenericType ? t.GetGenericArguments() : null;
      if (Listed(t)) return typeof(global::System.Collections.Generic.List<>).MakeGenericType(args);
      if (Mapped(t)) return typeof(global::System.Collections.Generic.Dictionary<,>).MakeGenericType(args);
      if (Grouped(t)) return typeof(global::System.Collections.Generic.HashSet<>).MakeGenericType(args);
      return t;
    }
    // A set or a dictionary with its own comparer cannot be built again from its items.
    static void Default(object x, global::System.Type t) {
      var item = t.GetGenericArguments()[0];
      object used = t.GetProperty("Comparer").GetValue(x);
      object plain = typeof(global::System.Collections.Generic.EqualityComparer<>).MakeGenericType(item).GetProperty("Default").GetValue(null);
      if (!object.Equals(used, plain)) throw new global::System.FormatException();
    }
    static void Encode(global::System.Text.Json.Utf8JsonWriter w, object x, global::System.Type t, bool input, global::System.Collections.Generic.HashSet<object> seen, int depth) {
      const long safe = 9007199254740991L;
      int limit = input ? Limit / 4 : Limit;
      if (depth > 48) throw new global::System.FormatException();
      var inner = global::System.Nullable.GetUnderlyingType(t);
      if (x == null) {
        if (t.IsValueType && inner == null) throw new global::System.FormatException();
        w.WriteNullValue();
        return;
      }
      if (inner != null) t = inner;
      var real = x.GetType();
      if (real != t) {
        if (real != Built(t) && !(Listed(t) && real == t.GetGenericArguments()[0].MakeArrayType())) throw new global::System.FormatException();
        t = real;
      }
      bool held = !t.IsValueType && !(x is string);
      if (held && !seen.Add(x)) throw new global::System.FormatException();
      if (t.IsEnum) w.WriteNumberValue(global::System.Convert.ToInt64(x, Plain));
      else if (x is bool) w.WriteBooleanValue((bool)x);
      else if (x is int) w.WriteNumberValue((int)x);
      else if (x is uint) w.WriteNumberValue((uint)x);
      else if (x is short) w.WriteNumberValue((short)x);
      else if (x is ushort) w.WriteNumberValue((ushort)x);
      else if (x is byte) w.WriteNumberValue((byte)x);
      else if (x is sbyte) w.WriteNumberValue((sbyte)x);
      else if (x is long) {
        long n = (long)x;
        if (n >= -safe && n <= safe) w.WriteNumberValue(n);
        else if (!input) w.WriteStringValue(n.ToString(Plain));
        else throw new global::System.FormatException();
      } else if (x is ulong) {
        ulong m = (ulong)x;
        if (m <= (ulong)safe) w.WriteNumberValue(m);
        else if (!input) w.WriteStringValue(m.ToString(Plain));
        else throw new global::System.FormatException();
      } else if (x is double) {
        double d = (double)x;
        if (double.IsNaN(d) || double.IsInfinity(d)) throw new global::System.FormatException();
        w.WriteNumberValue(d);
      } else if (x is float) {
        float f = (float)x;
        if (float.IsNaN(f) || float.IsInfinity(f)) throw new global::System.FormatException();
        w.WriteNumberValue(f);
      } else if (x is decimal) w.WriteStringValue(((decimal)x).ToString(Plain));
      else if (x is char) {
        if (char.IsSurrogate((char)x)) throw new global::System.FormatException();
        w.WriteStringValue(x.ToString());
      } else if (x is string) {
        string s = (string)x;
        if (s.Length > limit || Utf8.GetByteCount(s) > limit) throw new global::System.FormatException();
        w.WriteStringValue(s);
      } else if (x is global::System.DateTime) w.WriteStringValue(((global::System.DateTime)x).ToBinary().ToString(Plain));
      else if (x is global::System.TimeSpan) w.WriteStringValue(((global::System.TimeSpan)x).Ticks.ToString(Plain));
      else if (x is global::System.Guid) w.WriteStringValue(((global::System.Guid)x).ToString("D"));
      else if (t.IsArray) {
        var a = (global::System.Array)x;
        if (t.GetArrayRank() != 1 || a.Length > Items) throw new global::System.FormatException();
        var item = t.GetElementType();
        w.WriteStartArray();
        foreach (object each in a) Encode(w, each, item, input, seen, depth + 1);
        w.WriteEndArray();
      } else if (Is(t, "List\u00601") || Is(t, "HashSet\u00601")) {
        if (Is(t, "HashSet\u00601")) Default(x, t);
        var item = t.GetGenericArguments()[0];
        int count = 0;
        w.WriteStartArray();
        foreach (object each in (global::System.Collections.IEnumerable)x) {
          if (++count > Items) throw new global::System.FormatException();
          Encode(w, each, item, input, seen, depth + 1);
        }
        w.WriteEndArray();
      } else if (Is(t, "Dictionary\u00602")) {
        Default(x, t);
        var map = (global::System.Collections.IDictionary)x;
        var args = t.GetGenericArguments();
        if (map.Count > Items) throw new global::System.FormatException();
        w.WriteStartArray();
        foreach (global::System.Collections.DictionaryEntry pair in map) {
          w.WriteStartArray();
          Encode(w, pair.Key, args[0], input, seen, depth + 1);
          Encode(w, pair.Value, args[1], input, seen, depth + 1);
          w.WriteEndArray();
        }
        w.WriteEndArray();
      } else if (Walk(t)) {
        w.WriteStartObject();
        foreach (var field in Fields(t)) {
          w.WritePropertyName(field.Key);
          Encode(w, field.Value.GetValue(x), field.Value.FieldType, input, seen, depth + 1);
        }
        w.WriteEndObject();
      } else throw new global::System.FormatException();
      // Results may share objects; only a loop is refused there.
      if (held && !input) seen.Remove(x);
      if (w.BytesCommitted + w.BytesPending > limit) throw new global::System.FormatException();
    }
    static string Text(global::System.Text.Json.JsonElement e) {
      if (e.ValueKind != global::System.Text.Json.JsonValueKind.String) throw new global::System.FormatException();
      return e.GetString();
    }
    public static object Decode(global::System.Text.Json.JsonElement e, global::System.Type t, int depth) {
      if (depth > 48) throw new global::System.FormatException();
      var inner = global::System.Nullable.GetUnderlyingType(t);
      if (e.ValueKind == global::System.Text.Json.JsonValueKind.Null) {
        if (t.IsValueType && inner == null) throw new global::System.FormatException();
        return null;
      }
      if (inner != null) t = inner;
      t = Built(t);
      if (t.IsEnum) return global::System.Enum.ToObject(t, e.GetInt64());
      if (t == typeof(bool)) return e.GetBoolean();
      if (t == typeof(int)) return e.GetInt32();
      if (t == typeof(uint)) return e.GetUInt32();
      if (t == typeof(short)) return e.GetInt16();
      if (t == typeof(ushort)) return e.GetUInt16();
      if (t == typeof(byte)) return e.GetByte();
      if (t == typeof(sbyte)) return e.GetSByte();
      if (t == typeof(long)) return e.GetInt64();
      if (t == typeof(ulong)) return e.GetUInt64();
      if (t == typeof(double)) { double d = e.GetDouble(); if (double.IsNaN(d) || double.IsInfinity(d)) throw new global::System.FormatException(); return d; }
      if (t == typeof(float)) { float f = e.GetSingle(); if (float.IsNaN(f) || float.IsInfinity(f)) throw new global::System.FormatException(); return f; }
      if (t == typeof(decimal)) return decimal.Parse(Text(e), global::System.Globalization.NumberStyles.Number, Plain);
      if (t == typeof(char)) { string c = Text(e); if (c.Length != 1) throw new global::System.FormatException(); return c[0]; }
      if (t == typeof(string)) return Text(e);
      if (t == typeof(global::System.DateTime)) return global::System.DateTime.FromBinary(long.Parse(Text(e), Plain));
      if (t == typeof(global::System.TimeSpan)) return global::System.TimeSpan.FromTicks(long.Parse(Text(e), Plain));
      if (t == typeof(global::System.Guid)) return global::System.Guid.ParseExact(Text(e), "D");
      bool list = e.ValueKind == global::System.Text.Json.JsonValueKind.Array;
      if (list && e.GetArrayLength() > Items) throw new global::System.FormatException();
      if (t.IsArray) {
        if (!list || t.GetArrayRank() != 1) throw new global::System.FormatException();
        var item = t.GetElementType();
        var a = global::System.Array.CreateInstance(item, e.GetArrayLength());
        int at = 0;
        foreach (var each in e.EnumerateArray()) a.SetValue(Decode(each, item, depth + 1), at++);
        return a;
      }
      if (Is(t, "List\u00601")) {
        if (!list) throw new global::System.FormatException();
        var item = t.GetGenericArguments()[0];
        var made = (global::System.Collections.IList)global::System.Activator.CreateInstance(t);
        foreach (var each in e.EnumerateArray()) made.Add(Decode(each, item, depth + 1));
        return made;
      }
      if (Is(t, "HashSet\u00601")) {
        if (!list) throw new global::System.FormatException();
        var item = t.GetGenericArguments()[0];
        object made = global::System.Activator.CreateInstance(t);
        var add = t.GetMethod("Add", new global::System.Type[]{item});
        foreach (var each in e.EnumerateArray())
          if (!(bool)add.Invoke(made, new object[]{Decode(each, item, depth + 1)})) throw new global::System.FormatException();
        return made;
      }
      if (Is(t, "Dictionary\u00602")) {
        if (!list) throw new global::System.FormatException();
        var args = t.GetGenericArguments();
        var made = (global::System.Collections.IDictionary)global::System.Activator.CreateInstance(t);
        foreach (var pair in e.EnumerateArray()) {
          if (pair.ValueKind != global::System.Text.Json.JsonValueKind.Array || pair.GetArrayLength() != 2) throw new global::System.FormatException();
          made.Add(Decode(pair[0], args[0], depth + 1), Decode(pair[1], args[1], depth + 1));
        }
        return made;
      }
      if (Walk(t)) {
        if (e.ValueKind != global::System.Text.Json.JsonValueKind.Object) throw new global::System.FormatException();
        var fields = Fields(t);
        int count = 0;
        foreach (var member in e.EnumerateObject()) count++;
        if (count != fields.Length) throw new global::System.FormatException();
        object made = global::System.Runtime.CompilerServices.RuntimeHelpers.GetUninitializedObject(t);
        foreach (var field in fields) field.Value.SetValue(made, Decode(e.GetProperty(field.Key), field.Value.FieldType, depth + 1));
        return made;
      }
      throw new global::System.FormatException();
    }`;

const writer = String.raw`
    static volatile int records, attempts;
    public static bool Claim() {
      if (records >= 16 || attempts >= 64 || global::System.Threading.Interlocked.CompareExchange(ref Busy, 1, 0) != 0) return false;
      attempts++;
      return true;
    }
    // Only arguments that can be built again from what was written are kept.
    public static string Capture(object[] args, global::System.Type[] types) {
      try {
        string text = Json(args, types, true);
        using var doc = global::System.Text.Json.JsonDocument.Parse(text);
        for (int i = 0; i < types.Length; i++) Decode(doc.RootElement[i], types[i], 0);
        return text;
      } catch (global::System.Exception) { return null; }
    }
    public static void Save(string before, object value, global::System.Type type, object[] after, global::System.Type[] types, long ticks) {
      if (records >= 16) return;
      try {
        long ns = (long)(ticks * 1.0e9 / global::System.Diagnostics.Stopwatch.Frequency);
        Append("{\"args\":" + before + ",\"value\":" + (type == null ? "null" : One(value, type)) + ",\"after\":" + Json(after, types, false) + ",\"ns\":" + ns.ToString(Plain) + "}");
        records++;
      } catch (global::System.Exception) {}
    }`;
