import type { ProbeMode } from '../types.js';
import type { TypedSite } from './typed.js';

// Gleam's Erlang target maps these constructors to atoms and tagged tuples.
// The only foreign values used as application arguments are parsed below.
export function gleamRuntime(site: TypedSite, mode: ProbeMode) {
  const capture = mode === 'record';
  const bool = site.params.some((p) => p.type === 'Bool'),
    arrays = site.params.some((p) => p.type === 'List(Int)');
  return String.raw`
type FaCallsV4Path
type FaCallsV4Status
type FaCallsV4Option {
  Append
  ${capture ? 'Nanosecond' : 'Global\n  Trim'}
}
type FaCallsV4State {
  Undefined
  FaCallsV4Busy
  ${capture ? 'FaCallsV4Counts(Int, Int)' : ''}
}
@external(erlang, "erlang", "get")
fn fa_calls_v4_get(key: String) -> FaCallsV4State
@external(erlang, "erlang", "put")
fn fa_calls_v4_put(key: String, value: FaCallsV4State) -> FaCallsV4State
@external(erlang, "os", "getenv")
fn fa_calls_v4_env(key: List(Int)) -> FaCallsV4Path
@external(erlang, "binary", "bin_to_list")
fn fa_calls_v4_chars(key: String) -> List(Int)
@external(erlang, "filelib", "file_size")
fn fa_calls_v4_file_size(path: FaCallsV4Path) -> Int
@external(erlang, "file", "write_file")
fn fa_calls_v4_write(path: FaCallsV4Path, row: String, opts: List(FaCallsV4Option)) -> FaCallsV4Status
@external(erlang, "erlang", "is_atom")
fn fa_calls_v4_ok(x: FaCallsV4Status) -> Bool
@external(erlang, "erlang", "byte_size")
fn fa_calls_v4_size(x: String) -> Int
@external(erlang, "erlang", "integer_to_binary")
fn fa_calls_v4_decimal(x: Int) -> String
${(capture && arrays) || site.result === 'List(Int)' ? '@external(erlang, "erlang", "length")\nfn fa_calls_v4_length(xs: List(Int)) -> Int' : ''}

fn fa_calls_v4_append(row: String, limit: Int) -> Bool {
  let path = fa_calls_v4_env(fa_calls_v4_chars("FAST_ANYTHING_OUTPUT"))
  fa_calls_v4_size(row) + fa_calls_v4_file_size(path) <= limit &&
    fa_calls_v4_ok(fa_calls_v4_write(path, row, [Append]))
}

fn fa_calls_v4_safe(n: Int) -> Bool {
  n >= -9007199254740991 && n <= 9007199254740991
}

fn fa_calls_v4_number(n: Int) -> String {
  let s = fa_calls_v4_decimal(n)
  case fa_calls_v4_safe(n) {
    True -> s
    False -> "\"" <> s <> "\""
  }
}
${bool || site.result === 'Bool' ? '\nfn fa_calls_v4_bool(x: Bool) -> String {\n  case x {\n    True -> "true"\n    False -> "false"\n  }\n}\n' : ''}
${arrays || site.result === 'List(Int)' ? arrayWriter : ''}
${capture ? clock + (arrays ? arrayValidator : '') : reader + (arrays ? arrayReader : '') + (bool ? boolReader : '')}`;
}

const clock = `
@external(erlang, "erlang", "monotonic_time")
fn fa_calls_v4_clock(unit: FaCallsV4Option) -> Int
`;

const arrayValidator = `
@external(erlang, "lists", "all")
fn fa_calls_v4_all(check: fn(Int) -> Bool, xs: List(Int)) -> Bool
fn fa_calls_v4_valid_array(xs: List(Int)) -> Bool {
  fa_calls_v4_length(xs) <= 300000 && fa_calls_v4_all(fa_calls_v4_safe, xs)
}
`;

const arrayWriter = `
@external(erlang, "erlang", "iolist_to_binary")
fn fa_calls_v4_join(parts: List(String)) -> String
@external(erlang, "lists", "reverse")
fn fa_calls_v4_reverse(xs: List(a)) -> List(a)
fn fa_calls_v4_array(xs: List(Int)) -> String {
  fa_calls_v4_parts(xs, ["["], "")
}
fn fa_calls_v4_parts(xs: List(Int), parts: List(String), sep: String) -> String {
  case xs {
    [] -> fa_calls_v4_join(fa_calls_v4_reverse(["]", ..parts]))
    [x, ..rest] -> fa_calls_v4_parts(rest, [fa_calls_v4_number(x), sep, ..parts], ",")
  }
}
`;

const reader = `
@external(erlang, "erlang", "halt")
fn fa_calls_v4_stop(code: Int) -> a
@external(erlang, "file", "read_file")
fn fa_calls_v4_file(path: FaCallsV4Path) -> Result(String, FaCallsV4Status)
@external(erlang, "binary", "split")
fn fa_calls_v4_lines(data: String, sep: String, opts: List(FaCallsV4Option)) -> List(String)
@external(erlang, "erlang", "iolist_to_binary")
fn fa_calls_v4_bits(line: String) -> BitArray

fn fa_calls_v4_take(data: BitArray, expected: Int) -> BitArray {
  case data {
    <<c, tail:bits>> if c == expected -> tail
    _ -> fa_calls_v4_stop(2)
  }
}
fn fa_calls_v4_read_int(data: BitArray) -> #(Int, BitArray) {
  case data {
    <<45, rest:bits>> -> {
      let #(x, tail) = fa_calls_v4_unsigned(rest)
      #(0 - x, tail)
    }
    _ -> fa_calls_v4_unsigned(data)
  }
}
fn fa_calls_v4_unsigned(data: BitArray) -> #(Int, BitArray) {
  case data {
    <<48, tail:bits>> -> #(0, tail)
    <<digit, tail:bits>> if digit >= 49 && digit <= 57 -> fa_calls_v4_digits(tail, digit - 48)
    _ -> fa_calls_v4_stop(2)
  }
}
fn fa_calls_v4_digits(data: BitArray, n: Int) -> #(Int, BitArray) {
  case data {
    _ if n > 9007199254740991 -> fa_calls_v4_stop(2)
    <<digit, tail:bits>> if digit >= 48 && digit <= 57 -> fa_calls_v4_digits(tail, n * 10 + digit - 48)
    _ -> #(n, data)
  }
}
`;

const arrayReader = `
fn fa_calls_v4_read_list(data: BitArray) -> #(List(Int), BitArray) {
  case data {
    <<91, 93, tail:bits>> -> #([], tail)
    <<91, tail:bits>> -> fa_calls_v4_items(tail, [], 0)
    _ -> fa_calls_v4_stop(2)
  }
}
fn fa_calls_v4_items(data: BitArray, values: List(Int), n: Int) -> #(List(Int), BitArray) {
  let #(x, rest) = fa_calls_v4_read_int(data)
  case rest {
    _ if n >= 300000 -> fa_calls_v4_stop(2)
    <<93, tail:bits>> -> #(fa_calls_v4_reverse([x, ..values]), tail)
    <<44, tail:bits>> -> fa_calls_v4_items(tail, [x, ..values], n + 1)
    _ -> fa_calls_v4_stop(2)
  }
}
`;
const boolReader = `
fn fa_calls_v4_read_boolean(data: BitArray) -> #(Bool, BitArray) {
  case data {
    <<116, 114, 117, 101, tail:bits>> -> #(True, tail)
    <<102, 97, 108, 115, 101, tail:bits>> -> #(False, tail)
    _ -> fa_calls_v4_stop(2)
  }
}
`;
