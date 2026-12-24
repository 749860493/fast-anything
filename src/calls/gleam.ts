import { typed, type TypedSite } from './functional/typed.js';
import { gleamRuntime } from './functional/gleam-runtime.js';

function encode(type: string, name: string) {
  return type === 'Bool'
    ? 'fa_calls_v4_bool(' + name + ')'
    : type === 'List(Int)'
      ? 'fa_calls_v4_array(' + name + ')'
      : 'fa_calls_v4_number(' + name + ')';
}
function argsJson(site: TypedSite, params: string[]) {
  return (
    '"[" <> ' + site.params.map(({ type }, i) => encode(type, params[i]!)).join(' <> "," <> ') + ' <> "]"'
  );
}

function record(site: TypedSite, args: string[]) {
  const valid = site.params
    .filter((p) => p.type !== 'Bool')
    .map((p) =>
      p.type === 'Int' ? 'fa_calls_v4_safe(' + p.name + ')' : 'fa_calls_v4_valid_array(' + p.name + ')',
    )
    .join(' && ');
  const names = args.join(', ');
  return String.raw`  case fa_calls_v4_get("fa_calls_v4/gate") {
    FaCallsV4Counts(fa_calls_v4_a, fa_calls_v4_b) if fa_calls_v4_a >= 64 || fa_calls_v4_b >= 16 ->
      fa_calls_v4_original(${names})
    FaCallsV4Busy -> fa_calls_v4_original(${names})
    fa_calls_v4_state -> {
      let #(fa_calls_v4_tries, fa_calls_v4_records) = case fa_calls_v4_state {
        FaCallsV4Counts(a, b) -> #(a, b)
        Undefined | FaCallsV4Busy -> #(0, 0)
      }
      let _ = fa_calls_v4_put("fa_calls_v4/gate", FaCallsV4Busy)
      let fa_calls_v4_before = case ${valid} {
        True -> ${argsJson(site, args)}
        False -> ""
      }
      let fa_calls_v4_start = fa_calls_v4_clock(Nanosecond)
      let fa_calls_v4_result = ${site.binding.name}(${names})
      let fa_calls_v4_ns = fa_calls_v4_clock(Nanosecond) - fa_calls_v4_start
      let fa_calls_v4_written = case fa_calls_v4_before != "" && fa_calls_v4_size(fa_calls_v4_before) <= 2097152${site.result === 'List(Int)' ? ' && fa_calls_v4_length(fa_calls_v4_result) <= 300000' : ''} {
        True -> fa_calls_v4_append("{\"args\":" <> fa_calls_v4_before <> ",\"value\":" <> ${encode(site.result, 'fa_calls_v4_result')} <> ",\"after\":" <> fa_calls_v4_before <> ",\"ns\":" <> fa_calls_v4_decimal(fa_calls_v4_ns) <> "}\n", 8388608)
        False -> False
      }
      let fa_calls_v4_next = case fa_calls_v4_written {
        True -> fa_calls_v4_records + 1
        False -> fa_calls_v4_records
      }
      let _ = fa_calls_v4_put("fa_calls_v4/gate", FaCallsV4Counts(fa_calls_v4_tries + 1, fa_calls_v4_next))
      fa_calls_v4_result
    }
  }`;
}

function replay(site: TypedSite, args: string[]) {
  const values = site.params.map((_, i) => 'fa_calls_v4_arg_' + i);
  const declarations = site.params
    .map(({ type }, i) => {
      const read = type === 'Int' ? 'int' : type === 'Bool' ? 'boolean' : 'list';
      return `let fa_calls_v4_tail = fa_calls_v4_take(fa_calls_v4_tail, ${i === 0 ? 91 : 44})
      let #(${values[i]}, fa_calls_v4_tail) = fa_calls_v4_read_${read}(fa_calls_v4_tail)`;
    })
    .join('\n      ');
  return String.raw`  case fa_calls_v4_get("fa_calls_v4/gate") {
    FaCallsV4Busy -> fa_calls_v4_original(${args.join(', ')})
    Undefined -> {
      let _ = fa_calls_v4_put("fa_calls_v4/gate", FaCallsV4Busy)
      case fa_calls_v4_file(fa_calls_v4_env(fa_calls_v4_chars("FAST_ANYTHING_INPUT"))) {
        Ok(data) -> fa_calls_v4_replay(fa_calls_v4_lines(data, "\n", [Global, Trim]))
        Error(_) -> fa_calls_v4_stop(2)
      }
    }
  }
}

fn fa_calls_v4_replay(fa_calls_v4_lines: List(String)) -> ${site.result} {
  case fa_calls_v4_lines {
    [] -> fa_calls_v4_stop(0)
    [fa_calls_v4_line, ..fa_calls_v4_rest] -> {
      let fa_calls_v4_tail = case fa_calls_v4_size(fa_calls_v4_line) <= 2097152 {
        True -> fa_calls_v4_bits(fa_calls_v4_line)
        False -> fa_calls_v4_stop(2)
      }
      ${declarations}
      case fa_calls_v4_tail {
        <<93>> | <<93, 13>> -> {
          let result = ${site.binding.name}(${values.join(', ')})
          ${site.result === 'List(Int)' ? 'case fa_calls_v4_length(result) <= 300000 { True -> Nil False -> fa_calls_v4_stop(2) }' : ''}
          let row = "{\"value\":" <> ${encode(site.result, 'result')} <> ",\"after\":" <> ${argsJson(site, values)} <> "}\n"
          case fa_calls_v4_append(row, 33554432) {
            True -> fa_calls_v4_replay(fa_calls_v4_rest)
            False -> fa_calls_v4_stop(2)
          }
        }
        _ -> fa_calls_v4_stop(2)
      }
    }
  }`;
}

export const gleam = typed('gleam', (text, site, mode) => {
  const args = site.params.map((p) => p.name);
  const signature = site.params.map((p) => p.name + ': ' + p.type).join(', ');
  const entry = mode === 'record' ? record(site, args) : replay(site, args);
  const original = 'fn fa_calls_v4_original(' + signature + ') -> ' + site.result + ' {';
  return (
    text.slice(0, site.open) +
    '\n' +
    entry +
    '\n}\n\n' +
    original +
    text.slice(site.open, site.end) +
    '\n' +
    gleamRuntime(site, mode) +
    '\n' +
    text.slice(site.end)
  );
});
