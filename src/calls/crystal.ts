// Conservative Crystal adapter. It offers top-level `def`s in `crystal tool
// format` layout whose parameters and return type are all declared, as integers,
// Bool, String or integer arrays, and whose bodies show no effects. The probe is
// a module at the top of the copy, using only the standard library, plus a short
// block at the start of the chosen body. Replay data is parsed as JSON only.
import type { Adapter, Binding, ProbeMode, Shape } from './types.js';

type Parameter = { name: string; type: string; shape: Shape };
type Definition = {
  name: string;
  at: number; // offset of the `def` line
  from: number; // offset of the newline that ends a supported signature
  signature: string;
  body: string; // masked
  locals: string[];
  params?: Parameter[]; // set only when the whole definition can be probed
};

const CHAR = /'(?:\\(?:u\{[^}\n]*\}|[^\n][^'\n]*)|[^'\\\n])'/y;
const PERCENT = /%([qQwirx]?)([([{<|])/y;
const HEREDOC = /<<-('?)([A-Za-z_]\w*)\1/y;

/** Blanks comments and literal contents, keeping offsets. Undefined when unsure. */
function mask(text: string): string | undefined {
  const out = text.split('');
  const heredocs: { name: string; raw: boolean }[] = [];
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  // Scans a literal whose content starts at `i`; returns the index after it.
  const literal = (i: number, open: string, close: string, interpolates: boolean): number => {
    for (let depth = 0; i >= 0 && i < text.length;) {
      if (interpolates && text.startsWith('#{', i)) {
        i = code(i + 2, true);
        continue;
      }
      const c = text[i]!;
      if (c === close && depth === 0) return i + 1;
      if (c === open) depth++;
      else if (c === close) depth--;
      const width = c === '\\' ? 2 : 1;
      blank(i, i + width);
      i += width;
    }
    return -1;
  };
  // Whether a literal may start at `i`, as opposed to an operator.
  const starts = (i: number) => {
    let j = i - 1;
    while (j >= 0 && /[ \t\r]/.test(out[j]!)) j--;
    if (j < 0 || /[\n(,=~!&|{[;?:+\-*%<>^]/.test(out[j]!)) return out[i - 1] !== ':';
    const word = /(?<!\w)[A-Za-z_]\w*[?!]?$/.exec(text.slice(Math.max(0, j - 40), j + 1))?.[0];
    if (!word || word === 'def') return false;
    // `split /x/`: a space before and none after makes it an argument.
    return (
      /^(?:if|unless|when|while|until|return|and|or|then|else|elsif|in|do)$/.test(word) ||
      (j < i - 1 && !/[\s=]/.test(text[i + 1] ?? ' '))
    );
  };
  const code = (i: number, interpolated: boolean): number => {
    for (let braces = 0; i >= 0 && i < text.length;) {
      const c = text[i]!;
      PERCENT.lastIndex = HEREDOC.lastIndex = CHAR.lastIndex = i;
      const percent = c === '%' && starts(i) ? PERCENT.exec(text) : null;
      const heredoc = c === '<' ? HEREDOC.exec(text) : null;
      if (c === '#') {
        const end = text.indexOf('\n', i);
        blank(i, end < 0 ? text.length : end);
        i = end < 0 ? text.length : end;
      } else if (c === '\n' && heredocs.length) {
        for (const { name, raw } of heredocs.splice(0)) {
          const terminator = new RegExp(`\\n[ \\t]*${name}(?!\\w)`, 'g');
          terminator.lastIndex = i;
          const found = terminator.exec(text);
          if (!found) return -1;
          const stop = found.index + found[0].length;
          const hidden = !raw && text.slice(i, found.index).includes('#{');
          blank(i, stop);
          // Interpolation in a heredoc is not inspected, so mark it as a command.
          if (hidden) out[stop - 1] = '`';
          i = stop;
        }
      } else if (c === '"' || c === '`') {
        i = literal(i + 1, '', c, true);
      } else if (c === "'") {
        const found = CHAR.exec(text);
        if (!found) return -1;
        blank(i + 1, i + found[0].length - 1);
        i += found[0].length;
      } else if (percent) {
        const [all, kind, open] = percent as unknown as [string, string, string];
        if (kind === 'x') out[i] = '`';
        const close = ')]}>|'['([{<|'.indexOf(open)]!;
        i = literal(i + all.length, open === '|' ? '' : open, close, !/^[qwi]$/.test(kind));
      } else if (c === '/' && starts(i)) {
        i = literal(i + 1, '', '/', true);
      } else if (heredoc) {
        heredocs.push({ name: heredoc[2]!, raw: heredoc[1] !== '' });
        i += heredoc[0].length;
      } else if (interpolated && c === '}' && braces === 0) {
        return i + 1;
      } else {
        if (c === '{') braces++;
        else if (c === '}') braces--;
        i++;
      }
    }
    return interpolated ? -1 : i;
  };
  return code(0, false) < 0 || heredocs.length ? undefined : out.join('');
}

const OPENS =
  /^(?:(?:private|protected|abstract)[ \t]+)*(?:class|struct|module|lib|enum|union|annotation|macro|def|fun|if|unless|case|while|until|begin|select)\b/;
const TRAILING = /(?:\bdo(?:[ \t]*\|[^|\n]*\|)?|=[ \t]*(?:if|unless|case|begin|while|until)\b.*)[ \t]*$/;
const CLOSED = /(?<![.\w:])end[ \t\r]*$/;

/** Offsets of top-level `def` and `macro` lines, judged by column-0 layout. */
function heads(code: string): number[] | undefined {
  const found: number[] = [];
  let depth = 0;
  for (const line of code.matchAll(/^\S.*/gm)) {
    const content = line[0];
    if (/^end\b/.test(content) && --depth < 0) return undefined;
    if (depth === 0 && /^(?:private[ \t]+)?(?:def|macro)\b/.test(content)) found.push(line.index);
    if (!CLOSED.test(content) && (OPENS.test(content) || TRAILING.test(content))) depth++;
  }
  return depth === 0 ? found : undefined;
}

const INTEGER = /^U?Int(?:8|16|32|64)$/;
const PARAMETER =
  /^([a-z_]\w*)\s+:\s+([\w()]+)(?:\s*=\s*(?:-?\d[\d_]*(?:[iu](?:8|16|32|64))?|true|false|" *"|\[\] of \w+))?$/;

function shapeOf(type: string): Shape | undefined {
  const element = /^Array\((\w+)\)$/.exec(type)?.[1];
  if (element) return INTEGER.test(element) ? (element.startsWith('U') ? 'uints' : 'ints') : undefined;
  if (INTEGER.test(type)) return type.startsWith('U') ? 'uint' : 'int';
  return type === 'Bool' ? 'bool' : type === 'String' ? 'string' : undefined;
}

function parameters(list: string): Parameter[] | undefined {
  const parts = list.split(',').map((part) => part.trim());
  if (parts.at(-1) === '') parts.pop();
  const found = parts.map((part) => {
    const match = PARAMETER.exec(part);
    const shape = match ? shapeOf(match[2]!) : undefined;
    return match && shape ? { name: match[1]!, type: match[2]!, shape } : undefined;
  });
  return found.length && found.every((p) => p !== undefined) ? (found as Parameter[]) : undefined;
}

/** A def-level rescue or ensure would also run around the probe's own call. */
function hasClause(body: string): boolean {
  const opened = new Set<number>();
  for (const line of body.split('\n')) {
    const indent = line.search(/\S/);
    if (/^\s*(?:rescue|ensure)\b/.test(line) && !opened.has(indent)) return true;
    if (/\b(?:begin|do)\b/.test(line)) opened.add(indent);
  }
  return false;
}

function definition(text: string, code: string, at: number): Definition | undefined {
  const head = /(?:private[ \t]+)?(def|macro)[ \t]+([^\s(;]+)/y;
  head.lastIndex = at;
  const match = head.exec(code);
  // A receiver, as in `def self.x`, does not declare a top-level method.
  if (!match || match[2]!.includes('.')) return undefined;
  const [all, keyword, name] = match as unknown as [string, string, string];
  let end = at + all.length;
  let list = '';
  if (code[end] === '(') {
    const open = end;
    for (let level = 0; end < code.length; end++) {
      if (code[end] === '(') level++;
      else if (code[end] === ')' && --level === 0) break;
    }
    list = code.slice(open + 1, end++);
  }
  const returns = /[ \t]*:[ \t]*([\w()?]+)[ \t\r]*(?=\n)/y;
  returns.lastIndex = end;
  const returned = returns.exec(code);
  const after = returned ? returns.lastIndex : end;
  const eol = code.indexOf('\n', after);
  const single = CLOSED.test(code.slice(at, eol < 0 ? code.length : eol));
  // Clause keywords stay part of the body, so their effects are seen too.
  const stop = /\n(?=(?!(?:rescue|ensure|else)\b)\S)/g;
  stop.lastIndex = eol;
  const next = single || eol < 0 ? undefined : stop.exec(code)?.index;
  const body = code.slice(after, single ? (eol < 0 ? code.length : eol) : (next ?? code.length));
  const locals = [...list.matchAll(/([a-z_]\w*)\s*(?::|=|,|$)/g)].map((m) => m[1]!);
  const found: Definition = {
    name,
    at,
    from: eol,
    body,
    locals,
    signature: text.slice(at + all.length - name.length, after).replace(/\s+/g, ''),
  };
  const macros = code.slice(0, at);
  const conditional =
    (macros.match(/\{%-?\s*(?:if|unless|for|begin|verbatim)\b/g)?.length ?? 0) !==
    (macros.match(/\{%-?\s*end\b/g)?.length ?? 0);
  const result = returned?.[1];
  if (
    keyword === 'def' &&
    !conditional &&
    /^[a-z_]\w*[?!]?$/.test(name) &&
    next !== undefined &&
    /^end\b/.test(code.slice(next + 1)) &&
    !hasClause(body) &&
    result &&
    (result === 'Nil' || shapeOf(result.replace(/\?$/, '')))
  ) {
    const params = parameters(list);
    if (params) found.params = params;
  }
  return found;
}

const words = (list: string) => new Set(list.split(' '));
const RANDOM = words('rand shuffle shuffle! sample');
// Effects, nondeterminism, unsafe memory and calls that depend on the caller.
const BANNED = words(
  'puts print printf p pp gets read_line read_string system exit abort at_exit spawn sleep select yield previous_def super asm ' +
    'uninitialized pointerof STDIN STDOUT STDERR ARGV ARGF ENV File Dir IO FileUtils Process Signal Channel Fiber Thread ' +
    'Mutex Atomic Random Time Log HTTP Socket TCPSocket UDPSocket LibC GC Pointer',
);

function effectful({ body, locals }: Definition, unsafe: Set<string>): boolean {
  // Commands, instance or class variables and macro code.
  if (/`|@|\{\{|\{%/.test(body)) return true;
  const local = new Set(locals);
  const assigned =
    /(?<![.\w:])([a-z_]\w*)(?=\s*(?:,\s*[a-z_]\w*\s*)*(?:\|\||&&|<<|>>|[-+*/%|&^])?=(?![=~>]))/g;
  for (const m of body.matchAll(assigned)) local.add(m[1]!);
  for (const m of body.matchAll(/(?:\bdo|\{)\s*\|([^|\n]*)\|/g))
    for (const n of m[1]!.match(/\w+/g) ?? []) local.add(n);
  for (const m of body.matchAll(/[A-Za-z_]\w*(?:[!?](?!=))?/g)) {
    const word = m[0];
    const method = body[m.index - 1] === '.' && body[m.index - 2] !== '.';
    if (word === 'to_unsafe' || word.startsWith('unsafe_')) return true;
    if (!method && local.has(word)) continue;
    if (RANDOM.has(word) || (!method && (BANNED.has(word) || unsafe.has(word)))) return true;
  }
  return false;
}

function analyze(text: string, file: string): Definition[] {
  const code = /\.cr$/i.test(file) && !/FastAnythingProbe|fa_probe_/.test(text) ? mask(text) : undefined;
  const at = code === undefined ? undefined : heads(code);
  if (code === undefined || !at) return [];
  const all = at.map((offset) => definition(text, code, offset)).filter((d) => d !== undefined);
  // Calling an effectful function from this file is effectful too.
  const unsafe = new Set<string>();
  for (let size = -1; size !== unsafe.size;) {
    size = unsafe.size;
    for (const d of all) if (!unsafe.has(d.name) && effectful(d, unsafe)) unsafe.add(d.name);
  }
  // Overloads are refused: the replay call must reach exactly this body.
  return all.filter(
    (d) => d.params && !unsafe.has(d.name) && all.filter((o) => o.name === d.name).length === 1,
  );
}

const binding = (text: string, d: Definition): Binding => ({
  name: d.name,
  line: text.slice(0, d.at).split('\n').length,
  parameters: d.params!.map((p) => p.shape),
  signature: d.signature,
});

const HELPER = String.raw`require "json"

# Fast Anything probe: exists only in a disposable copy.
module FastAnythingProbe
  SAFE = 9007199254740991_i64
  @@busy = false
  @@count = -1
  @@bytes = 0_i64

  def self.output : String
    ENV["FAST_ANYTHING_OUTPUT"]
  end

  def self.encode(x : Nil) : String
    "null"
  end

  def self.encode(x : Bool) : String
    x.to_s
  end

  def self.encode(x : String) : String
    x.to_json
  end

  def self.encode(x : Int) : String
    x >= -SAFE && x <= SAFE ? x.to_s : x.to_s.to_json
  end

  def self.encode(x : Array) : String
    "[" + x.map { |item| encode(item) }.join(",") + "]"
  end

  def self.fits?(x : Bool) : Bool
    true
  end

  def self.fits?(x : String) : Bool
    x.bytesize <= 2_097_152 && x.valid_encoding?
  end

  def self.fits?(x : Int) : Bool
    x >= -SAFE && x <= SAFE
  end

  def self.fits?(x : Array) : Bool
    x.size <= 300_000 && x.all? { |item| fits?(item) }
  end

  def self.list(*args) : String
    "[" + args.map { |arg| encode(arg) }.join(",") + "]"
  end

  def self.before(*args) : String?
    return unless args.all? { |arg| fits?(arg) }
    json = list(*args)
    json.bytesize <= 2_097_152 ? json : nil
  end

  def self.shared?(value : Array, arg : Array) : Bool
    value.same?(arg)
  end

  def self.shared?(value, arg) : Bool
    false
  end

  # Returning an argument itself differs from returning a copy of it.
  def self.result(value, *args) : String
    args.each_with_index do |arg, index|
      return %({"crystal:arg":#{index}}) if shared?(value, arg)
    end
    encode(value)
  end

  def self.response(value, *args) : String
    %("value":#{result(value, *args)},"after":#{list(*args)})
  end

  def self.ready? : Bool
    return false if @@busy
    if @@count < 0
      seen = File.exists?(output) ? File.read(output) : ""
      @@bytes = seen.bytesize.to_i64
      @@count = seen.count('\n')
    end
    @@count < 16
  rescue
    exit 86
  end

  def self.timed(&)
    value = nil
    @@busy = true
    span = Time.measure do
      value = {yield}
    end
    {value.not_nil![0], span.total_nanoseconds.to_i64}
  ensure
    @@busy = false
  end

  def self.save(before : String, response : String, ns : Int64) : Nil
    row = %({"args":#{before},#{response},"ns":#{ns}}\n)
    return if @@bytes + row.bytesize > 8_388_608
    File.open(output, "a") { |file| file << row }
    @@count += 1
    @@bytes += row.bytesize
  rescue
    exit 86
  end

  def self.int(data : JSON::Any, type : T.class) : T forall T
    number = data.as_i64
    raise "unsafe integer" unless -SAFE <= number <= SAFE
    T.new(number)
  end

  def self.ints(data : JSON::Any, type : T.class) : Array(T) forall T
    data.as_a.map { |item| int(item, type) }
  end

  # Returns only for calls made while a case is already running.
  def self.replay(arity : Int32, &) : Nil
    return if @@busy
    @@busy = true
    input = ENV["FAST_ANYTHING_INPUT"]
    raise "input too large" if File.size(input) > 16_777_216
    File.open(output, "a") do |file|
      File.each_line(input) do |line|
        data = JSON.parse(line).as_a
        raise "arity mismatch" unless data.size == arity
        response = yield data
        file << '{' << response << "}\n"
      end
    end
    exit 0
  rescue
    exit 86
  end
end

`;

function reader({ shape, type }: Parameter, index: number): string {
  const data = `fa_probe_data[${index}]`;
  if (shape === 'bool' || shape === 'string') return `${data}.${shape === 'bool' ? 'as_bool' : 'as_s'}`;
  const list = shape === 'ints' || shape === 'uints';
  return `FastAnythingProbe.${list ? `ints(${data}, ${type.slice(6, -1)})` : `int(${data}, ${type})`}`;
}

function probe(name: string, params: Parameter[], mode: ProbeMode): string {
  if (mode === 'replay') {
    const copies = params.map((_, i) => `fa_probe_${i}`).join(', ');
    return [
      `  FastAnythingProbe.replay(${params.length}) do |fa_probe_data|`,
      ...params.map((p, i) => `    fa_probe_${i} = ${reader(p, i)}`),
      `    fa_probe_value = ${name}(${copies})`,
      `    FastAnythingProbe.response(fa_probe_value, ${copies})`,
      '  end',
    ].join('\n');
  }
  const args = params.map((p) => p.name).join(', ');
  const arrays = params.filter((p) => p.shape === 'ints' || p.shape === 'uints').map((p) => p.name);
  // Replay decodes every argument separately, so shared arrays are not recorded.
  const distinct = arrays
    .flatMap((a, i) => arrays.slice(i + 1).map((b) => ` && !${a}.same?(${b})`))
    .join('');
  return [
    `  if FastAnythingProbe.ready?${distinct}`,
    `    if fa_probe_before = FastAnythingProbe.before(${args})`,
    `      fa_probe_value, fa_probe_ns = FastAnythingProbe.timed { ${name}(${args}) }`,
    `      FastAnythingProbe.save(fa_probe_before, FastAnythingProbe.response(fa_probe_value, ${args}), fa_probe_ns)`,
    '      return fa_probe_value',
    '    end',
    '  end',
  ].join('\n');
}

export const crystal: Adapter = {
  languages: ['crystal'],
  discover(text, file) {
    return analyze(text, file).map((d) => binding(text, d));
  },
  instrument(text, file, target, mode) {
    const d = analyze(text, file).find((candidate) => {
      const b = binding(text, candidate);
      return b.name === target.name && b.line === target.line && b.signature === target.signature;
    });
    if (!d) return undefined;
    // Keep a byte order mark and a shebang line first.
    const top = /^﻿?(?:#![^\n]*\n)?/.exec(text)![0].length;
    return (
      text.slice(0, top) +
      HELPER +
      text.slice(top, d.from) +
      '\n' +
      probe(d.name, d.params!, mode) +
      text.slice(d.from)
    );
  },
};
