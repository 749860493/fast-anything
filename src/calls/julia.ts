// Conservative Julia adapter. It offers top-level named functions, long or short
// form, whose bodies only use parameters, locals, literal constants and calls
// that are not known to be effectful. The probe is a Base-only module at the top
// of the copy plus a short block at the start of the chosen body. It reads
// replay data with its own parser, never as Julia code.
import type { Adapter, Binding, ProbeMode, Shape } from './types.js';

// 'name' covers quoted symbols and field names, which are never keywords.
type Kind = 'word' | 'name' | 'number' | 'string' | 'char' | 'command' | 'macro' | 'op' | 'newline';
type Token = {
  kind: Kind;
  text: string;
  start: number;
  end: number;
  line: number;
  refs?: string[];
  unsafe?: boolean;
};
type Source = { tokens: Token[]; partner: Map<number, number>; depth: number[] };
type Definition = {
  name: string;
  at: number;
  from: number;
  to: number;
  short: boolean;
  top: boolean;
  safe: boolean;
  uses: string[];
  params: string[];
  shapes?: Shape[];
};

const words = (list: string) => new Set(list.split(' '));
const SCAN =
  /(\n)|([ \t\r\f\v\u{FEFF}]+|#(?!=)[^\n]*)|("""(?:\\[\s\S]|[^\\])*?"""|"(?!"")(?:\\[\s\S]|[^"\\])*")|(`(?:\\[\s\S]|[^`\\])*`)|(0x[\da-fA-F_]+|0b[01_]+|0o[0-7_]+|(?:\d[\d_]*(?:\.(?!\.)[\d_]*)?|\.\d[\d_]*)(?:[eEf][+-]?\d+)?)|(@(?:\.|[\p{L}_][\p{L}\p{N}_!]*))|([\p{L}\p{Nl}_∇∂∑∏∞](?:!(?!=)|[\p{L}\p{M}\p{N}\p{Nl}_∇∂∑∏∞′″])*)|(===|!==|>>>=|<<=|>>=|>>>|\/\/=|\.\.\.|==|!=|<=|>=|&&|\|\||->|=>|\|>|<:|>:|::|<<|>>|\/\/|\+=|-=|\*=|\/=|\\=|\^=|%=|&=|\|=|⊻=|÷=|[\s\S])/uy;
const CHAR = /'(?:\\(?:'|[^'\n]+)|[^'\\\n])'/uy;
const ASSIGN = /^(?:=|\+=|-=|\*=|\/=|\\=|\^=|%=|&=|\|=|⊻=|÷=|\/\/=|<<=|>>=|>>>=)$/;
const OPENERS = words('function if for while begin let try struct module baremodule quote do macro');
const BANNED = words(
  'function macro struct module baremodule quote global import using export const mutable abstract primitive',
);
const KEYWORDS = new Set([
  ...OPENERS,
  ...BANNED,
  ...words('elseif else end in isa break continue return catch finally local where outer type'),
]);
const MACROS = words('@inbounds @simd @views @view @assert @boundscheck @fastmath @inline @noinline @.');
// Input/output, clocks, randomness, tasks, reflection and unsafe memory.
const EFFECTS = words(
  'print println printstyled show display write read readline readlines readchomp eachline open close flush run pipeline download ' +
    'include include_string evalfile eval exit atexit quit sleep time time_ns rand randn rand! randn! shuffle shuffle! randperm randstring ' +
    'lock unlock schedule yield wait fetch put! take! Channel Task Condition Timer ccall cglobal llvmcall pointer unsafe_load unsafe_store! ' +
    'unsafe_wrap unsafe_pointer_to_objref pointer_from_objref ENV ARGS stdin stdout stderr devnull rm mkdir mkpath mv cp touch pwd cd chmod ' +
    'symlink tempname tempdir mktemp mktempdir isfile isdir ispath stat readdir walkdir homedir finalizer finalize GC objectid invoke ' +
    'invokelatest getfield setfield! getproperty setproperty! getglobal setglobal! isdefined Core Base Main Sys Libc Threads Distributed ' +
    'Random Dates Meta methods redirect_stdout redirect_stderr task_local_storage current_task remotecall',
);
// Constants and common pure functions that may appear without being called.
const VALUES = words(
  'nothing missing true false pi π ℯ Inf NaN im abs abs2 identity max min isodd iseven iszero isless isequal length first last sqrt ' +
    'isempty isdigit isletter isspace uppercase lowercase floor ceil round cmp gcd lcm count sum prod any all xor div mod rem',
);
const TYPE_NAME = /^(?:U?Int\d*|\p{Lu}[\p{L}\p{N}_]*\p{Ll}[\p{L}\p{N}_]*)$/u;
const TYPES = new Map<string, Shape>([
  ['Int', 'int'],
  ['Int64', 'int'],
  ['Integer', 'int'],
  ['Signed', 'int'],
  ['Float64', 'float'],
  ['AbstractFloat', 'float'],
  ['Bool', 'bool'],
  ['String', 'string'],
  ['AbstractString', 'string'],
  ['Real', 'json'],
  ['Number', 'json'],
  ['Any', 'json'],
  ['Vector', 'json'],
  ['AbstractVector', 'json'],
]);
const INT_LIST = /^(?:(?:Abstract)?Vector\{(?:Int|Int64|<:Integer)\}|Array\{(?:Int|Int64),1\})$/;

const isValue = (t: Token | undefined) =>
  !!t &&
  (['number', 'string', 'char', 'name'].includes(t.kind) ||
    /^[)\]}']$/.test(t.text) ||
    // `begin` and `end` are index values, as in `v[begin:n]`.
    (t.kind === 'word' && (t.text === 'begin' || t.text === 'end' || !KEYWORDS.has(t.text))));

/** Returns undefined for anything it cannot tokenize, so callers fail closed. */
function lex(text: string): Token[] | undefined {
  const tokens: Token[] = [];
  let at = 0;
  let line = 1;
  while (at < text.length) {
    let part: string;
    let kind: Kind | undefined;
    const last = tokens.at(-1);
    CHAR.lastIndex = SCAN.lastIndex = at;
    const char = !(last?.end === at && isValue(last)) && CHAR.exec(text);
    if (text.startsWith('#=', at)) {
      let nested = 0;
      let end = at;
      do {
        if (text.startsWith('#=', end)) (nested++, (end += 2));
        else if (text.startsWith('=#', end)) (nested--, (end += 2));
        else end++;
        if (end > text.length) return undefined;
      } while (nested);
      part = text.slice(at, end);
    } else if (char) {
      part = char[0]!;
      kind = 'char';
    } else {
      const match = SCAN.exec(text)!;
      part = match[0]!;
      const kinds: (Kind | undefined)[] = [
        'newline',
        undefined,
        'string',
        'command',
        'number',
        'macro',
        'word',
        'op',
      ];
      kind = kinds[match.slice(1).findIndex((group) => group !== undefined)];
      if (kind === 'op' && (part === '"' || part === '`')) return undefined;
    }
    if (kind) {
      const token: Token = { kind, text: part, start: at, end: at + part.length, line };
      const before = tokens.at(-2);
      // A quoted symbol or a field name, as opposed to a range or a keyword.
      if (
        kind === 'word' &&
        last?.end === at &&
        (last.text === ':' || last.text === '.') &&
        (last.text === ':') !== (before?.end === last.start && isValue(before))
      )
        token.kind = 'name';
      // Prefixed strings are string macros and do not interpolate.
      if (kind === 'string' && !(last?.kind === 'word' && last.end === at && !KEYWORDS.has(last.text))) {
        const refs: string[] = (token.refs = []);
        for (const found of part.matchAll(/\\[\s\S]|\$([\p{L}_][\p{L}\p{N}_!]*)?/gu)) {
          if (!found[0]!.startsWith('$')) continue;
          const name = found[1];
          if (name) refs.push(name);
          else {
            // Nested quotes would end the token early: refuse the whole file.
            const rest = part.slice(found.index);
            if (rest.split('(').length !== rest.split(')').length) return undefined;
            token.unsafe = true;
          }
        }
      }
      tokens.push(token);
    }
    line += part.split('\n').length - 1;
    at += part.length;
  }
  return tokens;
}

/** Matches brackets and keyword blocks, including `v[end]` and generators. */
function parse(text: string): Source | undefined {
  const tokens = lex(text);
  if (!tokens) return undefined;
  const partner = new Map<number, number>();
  const depth: number[] = [];
  const stack: number[] = [];
  const close = (i: number) => {
    const open = stack.pop()!;
    partner.set(open, i).set(i, open);
    depth[i] = stack.length;
  };
  let previous: Token | undefined;
  for (const [i, t] of tokens.entries()) {
    depth[i] = stack.length;
    const top = stack.length ? tokens[stack.at(-1)!]!.text : '';
    const bracket = /^[([{]$/.test(top);
    const indexed = bracket && stack.some((s) => tokens[s]!.text === '[');
    if (t.kind === 'op' && /^[([{]$/.test(t.text)) stack.push(i);
    else if (t.kind === 'op' && /^[)\]}]$/.test(t.text)) {
      if (top !== '([{'[')]}'.indexOf(t.text)]) return undefined;
      close(i);
    } else if (t.kind === 'word' && t.text === 'end') {
      if (!top || (bracket && !indexed)) return undefined;
      if (!bracket) close(i);
    } else if (
      t.kind === 'word' &&
      (OPENERS.has(t.text) || (t.text === 'type' && /^(?:abstract|primitive)$/.test(previous?.text ?? '')))
    ) {
      const clause =
        bracket &&
        (((t.text === 'for' || t.text === 'if') && isValue(previous)) || (t.text === 'begin' && indexed));
      if (!clause) stack.push(i);
    }
    if (t.kind !== 'newline') previous = t;
  }
  return stack.length ? undefined : { tokens, partner, depth };
}

/** Names that the token at `i` binds: assignments, loops, lambdas and `do`. */
function targets({ tokens, partner }: Source, i: number): string[] {
  const text = (k: number) => tokens[k]?.text ?? '';
  const named = (a: number, b: number) =>
    tokens
      .slice(a, b)
      .filter((t) => t.kind === 'word')
      .map((t) => t.text);
  const op = text(i);
  if (op === 'do' || op === 'local' || op === 'catch') {
    let end = i + 1;
    while (end < tokens.length && !['\n', ';', '='].includes(text(end))) end++;
    return named(i + 1, end);
  }
  const loop = op === 'in' || op === '∈';
  if (!loop && op !== '->' && !ASSIGN.test(op)) return [];
  const starts = (k: number) =>
    k < 0 || ['\n', ';', 'for', 'local', 'const', 'let', 'global'].includes(text(k));
  const introduces = (k: number) =>
    loop ? text(k) === 'for' || text(k) === ',' : op === '->' || starts(k);
  let j = i - 1;
  if (text(j - 1) === '::') j -= 2;
  if (text(j) === ')') {
    const open = partner.get(j)!;
    return introduces(open - 1) ? named(open, j) : [];
  }
  if (tokens[j]?.kind !== 'word') return [];
  if (loop) return introduces(j - 1) ? [text(j)] : [];
  const chain = [text(j)];
  while (text(j - 1) === ',' && tokens[j - 2]?.kind === 'word') chain.push(text((j -= 2)));
  return op !== '->' && starts(j - 1) ? chain : [chain[0]!];
}

/** Supported positional parameters only: `x` or `x::Type`. */
function shapesOf({ tokens, partner, depth }: Source, open: number): Shape[] | undefined {
  const groups: Token[][] = [[]];
  for (let j = open + 1; j < partner.get(open)!; j++) {
    const t = tokens[j]!;
    if (t.kind === 'newline') continue;
    if (t.text === ';') return undefined;
    if (t.text === ',' && depth[j] === depth[open]! + 1) groups.push([]);
    else groups.at(-1)!.push(t);
  }
  if (groups.length > 1 && !groups.at(-1)!.length) groups.pop();
  const shapes = groups.map(([name, colon, ...rest]): Shape | undefined => {
    if (name?.kind !== 'word' || KEYWORDS.has(name.text) || /^(?:_|Base|Core)$/.test(name.text))
      return undefined;
    if (!colon) return 'json';
    const type = rest.map((t) => t.text).join('');
    return colon.text !== '::' ? undefined : INT_LIST.test(type) ? 'ints' : TYPES.get(type);
  });
  return shapes.every((s) => s !== undefined) ? (shapes as Shape[]) : undefined;
}

function definitions(source: Source): Definition[] {
  const { tokens, partner, depth } = source;
  const text = (k: number) => tokens[k]?.text ?? '';
  const starts = (i: number) => {
    let j = i - 1;
    if (text(j) === '@inline' || text(j) === '@noinline') j--;
    if (j < 0 || text(j) === ';') return true;
    if (text(j) !== '\n') return false;
    while (text(j) === '\n') j--;
    const t = tokens[j];
    // A line ending in an operator or a lone macro continues onto this one.
    return !t || (t.kind !== 'macro' && (t.kind !== 'op' || /^[)\]}';]$/.test(t.text)));
  };
  // The last token of the signature, after the return type and `where`.
  const head = (open: number) => {
    let last = partner.get(open)!;
    let plain = true;
    if (text(last + 1) === '::') {
      last += 2;
      if (text(last + 1) === '{') last = partner.get(last + 1)!;
    }
    if (text(last + 1) === 'where') {
      plain = false;
      last += 2;
      if (text(last) === '{') last = partner.get(last)!;
    }
    return { last, plain };
  };
  const expressionEnd = (eq: number) => {
    let last = eq;
    for (let j = eq + 1; j < tokens.length; j++) {
      const t = tokens[j]!;
      if (t.text === '\n' || t.text === ';') {
        const previous = tokens[last]!;
        if (last === eq || (previous.kind === 'op' && !/^(?:[)\]}']|\.\.\.)$/.test(previous.text)))
          continue;
        break;
      }
      j = Math.max(j, partner.get(j) ?? j);
      last = j;
    }
    return last;
  };

  const found: Definition[] = [];
  for (const [i, t] of tokens.entries()) {
    if (t.kind !== 'word') continue;
    const long = t.text === 'function';
    const at = long ? i + 1 : i;
    const open = at + 1;
    const name = tokens[at];
    if (
      name?.kind !== 'word' ||
      KEYWORDS.has(name.text) ||
      text(open) !== '(' ||
      name.end !== tokens[open]!.start
    )
      continue;
    if (!long && !starts(i)) continue;
    const { last, plain } = head(open);
    if (!long && text(last + 1) !== '=') continue;
    const from = long ? last + 1 : last + 2;
    const to = long ? partner.get(i)! - 1 : expressionEnd(last + 1);
    const params: string[] = [];
    for (let j = open + 1, previous = '('; j < partner.get(open)!; j++) {
      if (tokens[j]!.kind === 'newline') continue;
      if (tokens[j]!.kind === 'word' && depth[j] === depth[open]! + 1 && /^[(,;]$/.test(previous))
        params.push(text(j));
      previous = text(j);
    }
    const shapes = plain ? shapesOf(source, open) : undefined;
    found.push({
      name: name.text,
      at,
      from,
      to,
      short: !long,
      top: depth[i] === 0 && starts(i),
      safe: true,
      uses: [],
      params,
      ...(shapes && { shapes }),
    });
  }
  return found;
}

/** Rejects effects and any value that is not local, literal or well known. */
function inspect(
  source: Source,
  d: Definition,
  constants: Set<string>,
  globals: Set<string>,
  functions: Set<string>,
) {
  const { tokens } = source;
  const local = new Set(d.params);
  for (let i = d.from; i <= d.to; i++) for (const name of targets(source, i)) local.add(name);
  for (let i = d.from; i <= d.to; i++) {
    const t = tokens[i]!;
    const fail = () => void (d.safe = false);
    if (t.unsafe || t.kind === 'command' || t.text === '$' || (t.kind === 'macro' && !MACROS.has(t.text)))
      fail();
    if (t.refs?.some((name) => !local.has(name) && !constants.has(name))) fail();
    if (t.kind !== 'word') continue;
    if (KEYWORDS.has(t.text)) {
      if (BANNED.has(t.text)) fail();
      continue;
    }
    if (local.has(t.text)) continue;
    d.uses.push(t.text);
    if (EFFECTS.has(t.text) || globals.has(t.text)) {
      fail();
      continue;
    }
    const next = tokens[i + 1];
    const touching = next?.start === t.end;
    const called =
      touching &&
      (next?.text === '(' || next?.text === '{' || (next?.text === '.' && tokens[i + 2]?.text === '('));
    const prefix = touching && next?.kind === 'string' && /^(?:r|raw|b|s)$/.test(t.text);
    const typed = /^(?:::|<:)$/.test(tokens[i - 1]?.text ?? '');
    if (
      !called &&
      !prefix &&
      !typed &&
      !constants.has(t.text) &&
      !functions.has(t.text) &&
      !VALUES.has(t.text) &&
      !TYPE_NAME.test(t.text)
    )
      fail();
  }
}

function analyze(text: string, file: string): { source: Source; found: Definition[] } | undefined {
  const source = /\.jl$/i.test(file) ? parse(text) : undefined;
  if (!source) return undefined;
  const { tokens, depth } = source;
  const constants = new Set<string>();
  const globals = new Set<string>();
  for (const [i, t] of tokens.entries()) {
    if (depth[i] !== 0 || !ASSIGN.test(t.text)) continue;
    const value = tokens[tokens[i + 1]?.text === '-' ? i + 2 : i + 1];
    const literal =
      tokens[i - 2]?.text === 'const' &&
      !!value &&
      !value.unsafe &&
      !value.refs?.length &&
      (['number', 'string', 'char'].includes(value.kind) ||
        value.text === 'true' ||
        value.text === 'false') &&
      /^[\n;]?$/.test(tokens[tokens.indexOf(value) + 1]?.text ?? '');
    for (const name of targets(source, i)) (literal ? constants : globals).add(name);
  }
  for (const name of globals) constants.delete(name);

  const all = definitions(source);
  const functions = new Set(all.map((d) => d.name));
  for (const d of all) inspect(source, d, constants, globals, functions);
  // Calling an unsafe function from this file is unsafe too.
  for (let changed = true; changed;) {
    changed = false;
    const bad = new Set(all.filter((d) => !d.safe).map((d) => d.name));
    for (const d of all) {
      if (d.safe && d.uses.some((name) => bad.has(name))) ((d.safe = false), (changed = true));
    }
  }
  const count = new Map<string, number>();
  for (const d of all) count.set(d.name, (count.get(d.name) ?? 0) + 1);
  return {
    source,
    found: all.filter(
      (d) => d.top && d.safe && d.shapes && count.get(d.name) === 1 && !globals.has(d.name),
    ),
  };
}

function binding({ tokens }: Source, d: Definition): Binding {
  const signature = tokens
    .slice(d.at, d.from - (d.short ? 1 : 0))
    .filter((t) => t.kind !== 'newline')
    .map((t) => t.text)
    .join('');
  return { name: d.name, line: tokens[d.at]!.line, parameters: d.shapes!, signature };
}

const PROBE = String.raw`# Fast Anything probe: exists only in a disposable copy.
module __FaProbe
const MODE = "__MODE__"
const SHAPES = String[__SHAPES__]
const SAFE = 9007199254740991
const busy = Ref(false)
const kinds = Ref{Any}(nothing)
const used = Ref(-1)
const written = Ref(0)

function quoted(x::String)
    isvalid(x) && sizeof(x) <= 8388608 || error("unsupported")
    io = IOBuffer()
    print(io, '"')
    for c in x
        if c == '"' || c == '\\'
            print(io, '\\', c)
        elseif c < ' '
            print(io, "\\u", string(UInt32(c), base = 16, pad = 4))
        else
            print(io, c)
        end
    end
    print(io, '"')
    String(take!(io))
end

# strict is used for inputs. Elsewhere, numbers that JSON cannot hold exactly
# become tagged strings.
function encode(x, strict::Bool)
    T = typeof(x)
    T === Bool && return x ? "true" : "false"
    T === String && return quoted(x)
    if T === Int64 || T === Float64
        isfinite(x) && -SAFE <= x <= SAFE && return string(x)
        strict && error("unsupported")
        return string(T === Int64 ? "{\"jl:int\":\"" : "{\"jl:float\":\"", x, "\"}")
    end
    if T === Vector{Int64} || T === Vector{Float64} || T === Vector{Bool} || T === Vector{String}
        length(x) <= 300000 || error("unsupported")
        return string('[', join((encode(v, strict) for v in x), ','), ']')
    end
    error("unsupported")
end
list(args, strict) = string('[', join((encode(a, strict) for a in args), ','), ']')

# Return values keep what plain JSON loses: whole floats, tuples and whether an
# argument itself was returned.
function result(x, args)
    x === nothing && return "null"
    if x isa Vector
        for (i, a) in enumerate(args)
            x === a && return string("{\"jl:arg\":", i, '}')
        end
    end
    x isa Tuple && return string("{\"jl:tuple\":[", join((result(v, args) for v in x), ','), "]}")
    x isa Float64 && isinteger(x) && return string("{\"jl:f64\":", encode(x, false), '}')
    x isa Vector{Float64} && return string("{\"jl:f64s\":", encode(x, false), '}')
    encode(x, false)
end

function fits(shape, T)
    shape == "int" && return T === Int64
    shape == "float" && return T === Float64
    shape == "bool" && return T === Bool
    shape == "string" && return T === String
    shape == "ints" && return T === Vector{Int64}
    T === Int64 || T === Float64 || T === Bool || T === String || T === Vector{Int64}
end

# A minimal reader for argument arrays. Data is never parsed as Julia code.
peek_at(b, i) = i <= length(b) ? b[i] : 0x00
function skip_blank(b, i)
    while Char(peek_at(b, i)) in " \t\r"
        i += 1
    end
    i
end
function read_string(b, i)
    out = UInt8[]
    while true
        c = b[i]
        c == UInt8('"') && return String(out), i + 1
        if c != UInt8('\\')
            push!(out, c)
            i += 1
            continue
        end
        escape = Char(b[i+1])
        if escape == 'u'
            code = parse(UInt32, String(b[i+2:i+5]); base = 16)
            i += 6
            if 0xd800 <= code <= 0xdbff && peek_at(b, i) == UInt8('\\') && peek_at(b, i + 1) == UInt8('u')
                low = parse(UInt32, String(b[i+2:i+5]); base = 16)
                0xdc00 <= low <= 0xdfff || error("malformed")
                code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
                i += 6
            end
            append!(out, codeunits(string(Char(code))))
        else
            k = findfirst(==(escape), "\"\\/bfnrt")
            k === nothing && error("malformed")
            push!(out, codeunits("\"\\/\b\f\n\r\t")[k])
            i += 2
        end
    end
end
function read_value(b, i, depth)
    i = skip_blank(b, i)
    c = Char(peek_at(b, i))
    c == '"' && return read_string(b, i + 1)
    if c == '['
        depth < 2 || error("malformed")
        items = Any[]
        i = skip_blank(b, i + 1)
        Char(peek_at(b, i)) == ']' && return items, i + 1
        while true
            item, i = read_value(b, i, depth + 1)
            push!(items, item)
            i = skip_blank(b, i)
            d = Char(peek_at(b, i))
            d == ']' && return items, i + 1
            d == ',' || error("malformed")
            i += 1
        end
    end
    j = i
    while Char(peek_at(b, j)) in "+-.0123456789aeflrstuE"
        j += 1
    end
    j > i || error("malformed")
    word = String(b[i:j-1])
    word == "true" && return true, j
    word == "false" && return false, j
    word == "-0" && return -0.0, j
    return parse(occursin(r"[.eE]", word) ? Float64 : Int64, word), j
end

# JSON drops the difference between 2 and 2.0: the live call's types restore it.
function restore(T, x)
    if T === Float64
        x isa Int64 || x isa Float64 || error("mismatch")
        return Float64(x)
    end
    T === Int64 && x === -0.0 && return 0
    T === Vector{Int64} && x isa Vector{Any} && return Int64[restore(Int64, v) for v in x]
    typeof(x) === T || error("mismatch")
    x
end

function replay(f, types)
    status = 0
    try
        open(ENV["FAST_ANYTHING_OUTPUT"], "a") do out
            for line in eachline(ENV["FAST_ANYTHING_INPUT"])
                b = codeunits(line)
                data, i = read_value(b, 1, 0)
                skip_blank(b, i) > length(b) && data isa Vector{Any} && length(data) == length(types) || error("malformed")
                args = Any[restore(T, x) for (T, x) in zip(types, data)]
                value = result(f(args...), args)
                write(out, "{\"value\":", value, ",\"after\":", list(args, false), "}\n")
            end
        end
    catch
        status = 86
    end
    exit(status)
end

function save(path, before, value, args, ns)
    row = try
        string("{\"args\":", before, ",\"value\":", result(value, args), ",\"after\":", list(args, false), ",\"ns\":", ns, "}\n")
    catch
        return
    end
    written[] + sizeof(row) <= 8388608 || return
    try
        open(io -> write(io, row), path, "a")
    catch
        exit(86)
    end
    used[] += 1
    written[] += sizeof(row)
end

function record(f, args, types)
    used[] < 16 && types == kinds[] || return nothing
    path = get(ENV, "FAST_ANYTHING_OUTPUT", "")
    isempty(path) && exit(86)
    if used[] < 0
        found = isfile(path)
        used[] = found ? count(==('\n'), read(path, String)) : 0
        written[] = found ? filesize(path) : 0
    end
    used[] < 16 || return nothing
    # Replay decodes each argument separately, so shared arrays are skipped.
    any(args[i] isa Vector && args[i] === args[j] for i in 1:length(args) for j in i+1:length(args)) && return nothing
    before = try
        list(args, true)
    catch
        return nothing
    end
    sizeof(before) <= 2097152 || return nothing
    busy[] = true
    try
        precompile(f, types)
        start = time_ns()
        value = f(args...)
        ns = Int64(time_ns() - start)
        save(path, before, value, args, ns)
        return Some(value)
    finally
        busy[] = false
    end
end

# nothing means "run the body as usual".
function probe(f, args::Tuple)
    busy[] && return nothing
    types = map(typeof, args)
    if kinds[] === nothing
        all(fits(s, T) for (s, T) in zip(SHAPES, types)) || return nothing
        kinds[] = types
    end
    if MODE == "replay"
        busy[] = true
        replay(f, kinds[])
    end
    record(f, args, types)
end
end
`;

function instrument(text: string, file: string, target: Binding, mode: ProbeMode): string | undefined {
  if (/__fa/i.test(text)) return undefined;
  const result = analyze(text, file);
  const d = result?.found.find((candidate) => {
    const b = binding(result.source, candidate);
    return b.name === target.name && b.line === target.line && b.signature === target.signature;
  });
  if (!result || !d) return undefined;
  const { tokens } = result.source;
  // Keep a byte order mark and a shebang line first.
  const top = /^\u{FEFF}?(?:#![^\n]*\n)?/u.exec(text)![0]!.length;
  const probe = PROBE.replace('__MODE__', mode).replace('__SHAPES__', () =>
    d.shapes!.map((s) => `"${s}"`).join(', '),
  );
  const call =
    `\nlet __fa = __FaProbe.probe(Core.getfield(Base.@__MODULE__(), Core.Symbol("${d.name}")), Core.tuple(${d.params.join(', ')}))\n` +
    '    __fa === nothing || return Base.something(__fa)\nend\n';
  const at = tokens[d.from - 1]!.end;
  const before = text.slice(0, top) + probe + text.slice(top, at);
  if (!d.short) return before + call + text.slice(at);
  const end = tokens[d.to]!.end;
  return `${before} begin${call}${text.slice(at, end)}\nend${text.slice(end)}`;
}

export const julia: Adapter = {
  languages: ['julia'],
  discover(text, file) {
    const result = analyze(text, file);
    return result ? result.found.map((d) => binding(result.source, d)) : [];
  },
  instrument,
};
