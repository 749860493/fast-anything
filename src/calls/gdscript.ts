import { isDeepStrictEqual } from 'node:util';
import type { Adapter, Binding, ProbeMode, Shape } from './types.js';

// Godot 4.2+ GDScript adapter. A top-level function is offered only when every
// parameter and the return value declare a supported type, and an allowlist shows
// that it works on local data: no member state, engine singletons, output,
// randomness, lambdas or await. The target is renamed and a wrapper with the
// original header takes its place, so every caller goes through the probe.

type Token = { text: string; start: number; end: number; name: boolean };
type Line = { indent: string; line: number; tokens: Token[] };
type Declaration = {
  head: Line;
  name: Token;
  close: number;
  colon: number;
  params: Token[][];
  body: Line[];
  blocked: boolean;
};
type Fn = {
  binding: Binding;
  start: number;
  name: Token;
  arrow: Token;
  colon: Token;
  params: string[];
  kinds: string[];
  returns: string;
  unit: string;
};

// Declared type: probe shape, Variant type and empty value.
const supported: Record<string, [Shape, string, string]> = {
  int: ['int', 'TYPE_INT', '0'],
  bool: ['bool', 'TYPE_BOOL', 'false'],
  String: ['string', 'TYPE_STRING', '""'],
  Array: ['json', 'TYPE_ARRAY', '[]'],
  'Array[int]': ['ints', 'TYPE_ARRAY', '[]'],
  'Array[String]': ['strings', 'TYPE_ARRAY', '[]'],
  PackedInt32Array: ['ints', 'TYPE_PACKED_INT32_ARRAY', 'PackedInt32Array()'],
  PackedInt64Array: ['ints', 'TYPE_PACKED_INT64_ARRAY', 'PackedInt64Array()'],
  PackedStringArray: ['strings', 'TYPE_PACKED_STRING_ARRAY', 'PackedStringArray()'],
};
// A runtime error makes a function without a return annotation give null, which
// the probe can detect. Typed containers keep theirs: their literals depend on it.
const unannotated = new Set(['int', 'bool', 'String', 'Array']);

const words = (list: string) => new Set(list.split(' '));
const literals = words('true false null PI TAU INF NAN');
const keywords = words(
  'var const if elif else for while match return break continue pass and or not in is as when _',
);
const types = words(
  'int float bool String StringName Array Dictionary Variant Vector2i PackedByteArray PackedInt32Array PackedInt64Array PackedFloat32Array PackedFloat64Array PackedStringArray',
);
const builtins = words(
  'abs absf absi ceil ceilf ceili char clamp clampf clampi floor floorf floori fmod fposmod hash is_equal_approx is_inf is_nan is_zero_approx len log max maxf maxi min minf mini ord posmod pow range round roundf roundi sign signi snappedi sqrt str typeof wrapi',
);
const impure = words('shuffle pick_random call callv call_deferred bind connect emit');
const virtual =
  /^_(?:init|static_init|ready|process|physics_process|initialize|finalize|enter_tree|exit_tree|notification|input|unhandled_input|unhandled_key_input|shortcut_input|gui_input|draw|get|set|get_property_list|to_string|iter_init|iter_next|iter_get)$/;

const lexeme =
  /(?<comment>#[^\n]*)|[r&^]?(?:"""(?:\\[\s\S]|[^\\])*?"""|'''(?:\\[\s\S]|[^\\])*?'''|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|(?<word>[\p{L}\p{N}_]+)|(?<newline>\n)|(?<skip>\\\r?\n|[ \t\r\uFEFF]+)|->|:=|==|!=|<=|>=|[\s\S]/gu;

// Logical lines: brackets and backslashes join physical lines, comments vanish.
function lex(source: string): Line[] | undefined {
  const lines: Line[] = [];
  let current: Line | undefined;
  let depth = 0,
    line = 1,
    lineStart = source.startsWith('\uFEFF') ? 1 : 0;
  for (const match of source.matchAll(lexeme)) {
    const text = match[0],
      start = match.index,
      group = match.groups!;
    if (group.newline) {
      if (!depth) current = undefined;
    } else if (!group.comment && !group.skip) {
      if (text === '"' || text === "'") return; // unterminated
      if ('([{'.includes(text)) depth++;
      else if (')]}'.includes(text) && --depth < 0) return;
      if (!current) lines.push((current = { indent: source.slice(lineStart, start), line, tokens: [] }));
      current.tokens.push({
        text,
        start,
        end: start + text.length,
        name: !!group.word && !/^\p{N}/u.test(text),
      });
    }
    const last = text.lastIndexOf('\n');
    if (last >= 0) {
      line += text.split('\n').length - 1;
      lineStart = start + last + 1;
    }
  }
  return depth ? undefined : lines;
}

// Split at the commas that are not nested in brackets.
function split(tokens: Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if ('([{'.includes(t.text)) depth++;
    else if (')]}'.includes(t.text)) depth--;
    if (t.text === ',' && !depth) parts.push([]);
    else parts.at(-1)!.push(t);
  }
  return parts.filter((part) => part.length);
}

const literal = (tokens: Token[], constants: Set<string>) =>
  tokens.every((t) => !t.name || literals.has(t.text) || constants.has(t.text));

// The sibling functions a body calls, or undefined when it is not data-only.
function analyze(fn: Declaration, siblings: Set<string>, constants: Set<string>): Set<string> | undefined {
  const calls = new Set<string>();
  const scope = new Map<string, number>(); // local name -> indentation of its block
  for (const param of fn.params) {
    const equals = param.findIndex((t) => t.text === '=' || t.text === ':=');
    if (equals >= 0 && !literal(param.slice(equals + 1), constants)) return;
    scope.set(param[0]!.text, 0);
  }
  for (const { indent, tokens } of fn.body) {
    for (const [name, depth] of scope) if (depth > indent.length) scope.delete(name);
    for (const [i, t] of tokens.entries()) {
      const before = tokens[i - 1]?.text;
      if (t.text === '$' || t.text === '@') return;
      if (!t.name) continue;
      if (before === '.') {
        if (impure.has(t.text)) return;
      } else if (before === 'var' || before === 'const') scope.set(t.text, indent.length);
      else if (before === 'for') scope.set(t.text, indent.length + 1);
      else if (
        keywords.has(t.text) ||
        types.has(t.text) ||
        literals.has(t.text) ||
        constants.has(t.text) ||
        scope.has(t.text)
      )
        continue;
      else if (tokens[i + 1]?.text !== '(') return;
      else if (siblings.has(t.text)) calls.add(t.text);
      else if (!builtins.has(t.text)) return;
    }
  }
  return calls;
}

function functions(text: string, file: string): Fn[] {
  if (!file.endsWith('.gd') || text.includes('__fa_')) return [];
  const lines = lex(text);
  if (!lines) return [];
  const constants = new Set<string>();
  const declared: Declaration[] = [];
  let current: Declaration | undefined;
  let blocked = false;
  for (const line of lines) {
    if (line.indent) {
      current?.body.push(line);
      continue;
    }
    current = undefined;
    const t = line.tokens;
    if (t[0]!.text === '@') {
      // These annotations change how the following function is called.
      if ((t[1]?.text === 'rpc' || t[1]?.text === 'abstract') && !t.some((x) => x.text === 'func'))
        blocked = true;
      continue;
    }
    const at = t[0]!.text === 'static' ? 1 : 0;
    if (t[at]?.text === 'func' && t[at + 1]?.name && t[at + 2]?.text === '(') {
      let close = at + 2;
      for (let depth = 0; close < t.length; close++) {
        if (t[close]!.text === '(') depth++;
        else if (t[close]!.text === ')' && !--depth) break;
      }
      const colon = t.findIndex((x, i) => i > close && x.text === ':');
      if (colon > 0) {
        const inline = t.slice(colon + 1);
        current = {
          head: line,
          name: t[at + 1]!,
          close,
          colon,
          blocked,
          params: split(t.slice(at + 3, close)),
          body: inline.length ? [{ indent: '\t', line: line.line, tokens: inline }] : [],
        };
        declared.push(current);
      }
    } else if (t[0]!.text === 'const' && t[1]?.name) {
      const equals = t.findIndex((x) => x.text === '=' || x.text === ':=');
      if (equals > 0 && literal(t.slice(equals + 1), constants)) constants.add(t[1].text);
    }
    blocked = false;
  }
  const siblings = new Set(declared.map((f) => f.name.text));
  if (siblings.size !== declared.length) return [];
  const calls = new Map(declared.map((f) => [f.name.text, analyze(f, siblings, constants)]));
  // A function is data-only only when everything it calls is too.
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, used] of calls) {
      if (used && [...used].some((other) => !calls.get(other))) {
        calls.set(name, undefined);
        changed = true;
      }
    }
  }
  const unit = lines.find((l) => l.indent)?.indent ?? '\t';
  return declared.flatMap((f): Fn[] => {
    const { tokens } = f.head;
    const name = f.name.text;
    const arrow = tokens[f.close + 1];
    const join = (list: Token[]) => list.map((t) => t.text).join('');
    const returns = join(tokens.slice(f.close + 2, f.colon));
    const kinds = f.params.map((p) => {
      const equals = p.findIndex((t) => t.text === '=');
      return p[1]?.text === ':' ? join(p.slice(2, equals < 0 ? p.length : equals)) : '';
    });
    if (!calls.get(name) || f.blocked || virtual.test(name) || arrow?.text !== '->') return [];
    if (![returns, ...kinds].every((type) => Object.hasOwn(supported, type))) return [];
    const signature = tokens
      .slice(0, f.colon)
      .reduce(
        (s, t) => s + (/[\p{L}\p{N}_]$/u.test(s) && /^[\p{L}\p{N}_]/u.test(t.text) ? ' ' : '') + t.text,
        '',
      );
    return [
      {
        binding: { name, line: f.head.line, parameters: kinds.map((k) => supported[k]![0]), signature },
        start: tokens[0]!.start,
        name: f.name,
        arrow,
        colon: tokens[f.colon]!,
        params: f.params.map((p) => p[0]!.text),
        kinds,
        returns,
        unit,
      },
    ];
  });
}

// The body of the wrapper that replaces the target.
function wrapper(fn: Fn, mode: ProbeMode): string {
  const names = fn.params.join(', ');
  const inner = `__fa_call_${fn.binding.name}`;
  const [, variant, empty] = supported[fn.returns]!;
  const enter = String.raw`	if Engine.has_meta("__fa_probe_busy")${mode === 'record' ? ' or Engine.get_meta("__fa_probe_count", 0) >= 16' : ''}:
		var __fa_inner: Variant = ${inner}(${names})
		if typeof(__fa_inner) == TYPE_NIL:
			Engine.set_meta("__fa_probe_bad", true)
			return ${empty}
		return __fa_inner
	Engine.set_meta("__fa_probe_busy", true)
`;
  if (mode === 'record') {
    return (
      enter +
      String.raw`	var __fa_before: String = __fa_probe_args([${names}])
	var __fa_start: int = Time.get_ticks_usec()
	var __fa_value: Variant = ${inner}(${names})
	var __fa_ns: int = (Time.get_ticks_usec() - __fa_start) * 1000
	Engine.remove_meta("__fa_probe_busy")
	if typeof(__fa_value) == TYPE_NIL:
		return ${empty}
	if not __fa_before.is_empty() and typeof(__fa_value) == ${variant}:
		var __fa_after: String = __fa_probe_encode([${names}], false, 8388608)
		var __fa_result: String = __fa_probe_encode(__fa_value, false, 8388608)
		if not __fa_after.is_empty() and not __fa_result.is_empty():
			var __fa_row: String = "{\"args\":%s,\"after\":%s,\"value\":%s,\"ns\":%d}" % [__fa_before, __fa_after, __fa_result, __fa_ns]
			var __fa_saved: bool = __fa_probe_write(__fa_row, 8388608)
			Engine.set_meta("__fa_probe_count", Engine.get_meta("__fa_probe_count", 0) + 1 if __fa_saved else 16)
	return __fa_value
`
    );
  }
  // Rows are written only after every case succeeds. The busy flag stays set,
  // so the final call is an ordinary one if the engine lets the caller go on.
  return (
    enter +
    String.raw`	var __fa_rows: PackedStringArray = PackedStringArray()
	for __fa_case in __fa_probe_cases(${JSON.stringify(fn.kinds)}):
		var __fa_value: Variant = ${inner}(${fn.params.map((_, i) => `__fa_case[${i}]`).join(', ')})
		var __fa_after: String = __fa_probe_encode(__fa_case, false, 8388608)
		var __fa_result: String = __fa_probe_encode(__fa_value, false, 8388608)
		if Engine.has_meta("__fa_probe_bad") or typeof(__fa_value) != ${variant} or __fa_after.is_empty() or __fa_result.is_empty():
			__fa_rows.clear()
			break
		__fa_rows.append("{\"value\":%s,\"after\":%s}" % [__fa_result, __fa_after])
	var __fa_saved: bool = not __fa_rows.is_empty() and __fa_probe_write("\n".join(__fa_rows), 33554432)
	__fa_probe_stop(0 if __fa_saved else 86)
	return ${fn.binding.name}(${names})
`
  );
}

// Static, so that both static and instance targets can use them.
const runtime = String.raw`
static func __fa_probe_json(value: Variant, strict: bool, left: Array, depth: int) -> String:
	left[0] -= 1
	if depth > 12 or left[0] < 0:
		return ""
	match typeof(value):
		TYPE_NIL:
			return "null"
		TYPE_BOOL:
			return "true" if value else "false"
		TYPE_INT:
			if value >= -9007199254740991 and value <= 9007199254740991:
				return str(value)
			return "" if strict else "\"%d\"" % value
		TYPE_STRING:
			left[0] -= value.length()
			if left[0] < 0:
				return ""
			var text: String = value.replace("\\", "\\\\").replace("\"", "\\\"")
			for code in range(1, 32):
				text = text.replace(String.chr(code), "\\u%04x" % code)
			return "\"" + text + "\""
		TYPE_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_STRING_ARRAY:
			if value.size() > mini(300000, left[0]):
				return ""
			var items: PackedStringArray = PackedStringArray()
			for item in value:
				var encoded: String = __fa_probe_json(item, strict, left, depth + 1)
				if encoded.is_empty():
					return ""
				items.append(encoded)
			return "[" + ",".join(items) + "]"
	return ""

static func __fa_probe_encode(value: Variant, strict: bool, limit: int) -> String:
	var text: String = __fa_probe_json(value, strict, [limit], 0)
	return text if text.to_utf8_buffer().size() <= limit else ""

static func __fa_probe_args(values: Array) -> String:
	# Aliased containers would replay as separate copies, so skip them.
	for i in values.size():
		for j in i:
			if typeof(values[i]) >= TYPE_ARRAY and is_same(values[i], values[j]):
				return ""
	return __fa_probe_encode(values, true, 2097152)

static func __fa_probe_write(row: String, limit: int) -> bool:
	var path: String = OS.get_environment("FAST_ANYTHING_OUTPUT")
	var file: FileAccess = FileAccess.open(path, FileAccess.READ_WRITE if FileAccess.file_exists(path) else FileAccess.WRITE)
	if file == null:
		return false
	file.seek_end()
	var bytes: PackedByteArray = (row + "\n").to_utf8_buffer()
	if file.get_position() + bytes.size() > limit:
		return false
	file.store_buffer(bytes)
	file.close()
	return true

static func __fa_probe_value(data: Variant, kind: String, depth: int) -> Array:
	# Returns the converted value in a list. An empty list means invalid data.
	if typeof(data) == TYPE_FLOAT and absf(data) <= 9007199254740991.0 and data == floorf(data):
		data = int(data)
	match typeof(data):
		TYPE_INT:
			return [data] if kind in ["int", ""] else []
		TYPE_BOOL:
			return [data] if kind in ["bool", ""] else []
		TYPE_STRING:
			return [data] if kind in ["String", ""] else []
		TYPE_NIL:
			return [null] if kind == "" else []
		TYPE_ARRAY:
			var element: String = {"": "", "Array": "", "Array[int]": "int", "Array[String]": "String", "PackedInt32Array": "int", "PackedInt64Array": "int", "PackedStringArray": "String"}.get(kind, "?")
			if element == "?" or depth > 12:
				return []
			var items: Array = []
			for item in data:
				var converted: Array = __fa_probe_value(item, element, depth + 1)
				if converted.is_empty() or (kind == "PackedInt32Array" and (converted[0] < -2147483648 or converted[0] > 2147483647)):
					return []
				items.append(converted[0])
			match kind:
				"Array[int]":
					return [Array(items, TYPE_INT, &"", null)]
				"Array[String]":
					return [Array(items, TYPE_STRING, &"", null)]
				"PackedInt32Array":
					return [PackedInt32Array(items)]
				"PackedInt64Array":
					return [PackedInt64Array(items)]
				"PackedStringArray":
					return [PackedStringArray(items)]
			return [items]
	return []

static func __fa_probe_cases(kinds: Array) -> Array:
	var file: FileAccess = FileAccess.open(OS.get_environment("FAST_ANYTHING_INPUT"), FileAccess.READ)
	if file == null or file.get_length() > 16777216:
		return []
	var cases: Array = []
	for line in file.get_as_text().split("\n", false):
		var json: JSON = JSON.new()
		if json.parse(line) != OK or typeof(json.data) != TYPE_ARRAY or json.data.size() != kinds.size():
			return []
		var args: Array = []
		for i in kinds.size():
			var converted: Array = __fa_probe_value(json.data[i], kinds[i], 0)
			if converted.is_empty():
				return []
			args.append(converted[0])
		cases.append(args)
	return cases

static func __fa_probe_stop(code: int) -> void:
	var loop: Variant = Engine.get_main_loop()
	if loop != null and loop.has_method("quit"):
		loop.quit(code)
	# quit() waits for the current call stack. Windows can end the process here
	# with status 0; a failed replay is then rejected because it wrote nothing.
	# Elsewhere a self-kill is a signal, so the caller has to finish first.
	if OS.get_name() == "Windows":
		OS.kill(OS.get_process_id())
		OS.delay_msec(1000)
`;

export const gdscript: Adapter = {
  languages: ['gdscript'],
  discover: (text, file) => functions(text, file).map((fn) => fn.binding),
  instrument(text, file, target, mode) {
    const fn = functions(text, file).find((f) => f.binding.name === target.name);
    const key = (b: Binding) => [b.line, b.signature, b.parameters];
    if (!fn || !isDeepStrictEqual(key(fn.binding), key(target))) return;
    const header = text.slice(fn.start, fn.colon.end);
    const cut = unannotated.has(fn.returns) ? fn.arrow.start : fn.colon.start;
    const renamed =
      text.slice(0, fn.name.start) +
      `__fa_call_${target.name}` +
      text.slice(fn.name.end, cut) +
      text.slice(fn.colon.start);
    // Godot rejects mixed indentation, so follow the file's own unit.
    const probe = (wrapper(fn, mode) + runtime).replace(/^\t+/gm, (tabs) => fn.unit.repeat(tabs.length));
    return `${renamed}\n\n${header}\n${probe}`;
  },
};
