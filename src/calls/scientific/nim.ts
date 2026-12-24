import type { NimProc } from '../nim.js';
import type { ProbeMode } from '../types.js';

const common = String.raw`
from std/os as fav4os import nil
var fav4busy = false
var fav4bytes = 0
var fav4count = 0
const fav4safe = 9007199254740991'i64

proc fav4require(ok: bool) =
  if not ok: raise newException(ValueError, "malformed call")

proc fav4put(s: var string, n: int64, input: bool) =
  let wide = n < -fav4safe or n > fav4safe
  fav4require(not input or not wide)
  if wide: s.add('"')
  s.add($n)
  if wide: s.add('"')
  fav4require(s.len <= 33554432)

proc fav4save(s: string, limit: int) =
  fav4require(fav4bytes + s.len + 1 <= limit)
  let f = open(fav4os.getEnv("FAST_ANYTHING_OUTPUT"), fmAppend)
  defer: f.close()
  f.write(s, "\n")
  fav4bytes += s.len + 1
  inc fav4count
`;

const reader = `
from std/strutils as fav4str import nil
proc fav4expect(s: string, p: var int, ch: char) =
  fav4require(p < s.len and s[p] == ch)
  inc p

proc fav4read(s: string, p: var int, lo, hi: int64): int64 =
  let first = p
  if p < s.len and s[p] == '-': inc p
  let digits = p
  while p < s.len and s[p] in {'0'..'9'}: inc p
  fav4require(p > digits and p - digits <= 16 and (p == digits + 1 or s[digits] != '0'))
  result = fav4str.parseBiggestInt(s[first..<p])
  fav4require(result >= lo and result <= hi and result >= -fav4safe and result <= fav4safe)
`;

function emit(site: NimProc, names: string[], input: boolean) {
  const put = (name: string, vector: boolean, before: boolean) =>
    vector
      ? `fav4require(${name}.len <= 300000)
fav4line.add('[')
for fav4i, fav4x in ${name}:
  if fav4i != 0: fav4line.add(',')
  fav4put(fav4line, int64(fav4x), ${before})
fav4line.add(']')`
      : `fav4put(fav4line, int64(${name}), ${before})`;
  const args = site.args.map((a, i) => (i ? "fav4line.add(',')\n" : '') + put(names[i]!, a.vector, input));
  if (input)
    return [
      String.raw`var fav4line = "{\"args\":["`,
      ...args,
      "fav4line.add(']')",
      'fav4require(fav4line.len - 8 <= 2097152)',
    ].join('\n');
  return [
    String.raw`fav4line.add("\"value\":")`,
    site.result ? put('fav4value', site.result.vector, false) : 'fav4line.add("null")',
    String.raw`fav4line.add(",\"after\":[")`,
    ...args,
    'fav4line.add("]}")',
  ].join('\n');
}

const indent = (code: string, spaces = 2) =>
  code
    .split('\n')
    .map((s) => (s ? ' '.repeat(spaces) + s : s))
    .join('\n');

export function nimProbe(text: string, site: NimProc, mode: ProbeMode) {
  const names = site.args.map((a) => a.name);
  const original = site.header
    .replace(/^proc\s+\w+\*?/, 'proc fav4original')
    .slice(0, -1)
    .trimEnd();
  const call = (args: string[]) => `fav4original(${args.join(', ')})`;
  const normal = (site.result ? 'return ' : '') + call(names) + (site.result ? '' : '\nreturn');
  const run = (args: string[]) => (site.result ? 'let fav4value = ' : '') + call(args);
  const record = `if fav4busy or fav4count >= 16:
${indent(normal)}
fav4busy = true
defer: fav4busy = false
var fav4before: string
try:
${indent(emit(site, names, true))}
  fav4before = fav4line
except CatchableError:
${indent(normal)}
${run(names)}
try:
  var fav4line = fav4before & ","
${indent(emit(site, names, false))}
  fav4save(fav4line, 8388608)
except CatchableError:
  discard
${site.result ? 'return fav4value' : ''}`;
  const actual = names.map((_, i) => 'fav4a' + i);
  const read = site.args
    .map(({ vector, element }, i) => {
      const expr = `${element}(fav4read(fav4row, fav4p, int64(low(${element})), int64(high(${element}))))`;
      const x = actual[i]!;
      return (
        (i ? "fav4expect(fav4row, fav4p, ',')\n" : '') +
        (vector
          ? `var ${x}: seq[${element}] = @[]
fav4expect(fav4row, fav4p, '[')
if fav4p < fav4row.len and fav4row[fav4p] != ']':
  while true:
    fav4require(${x}.len < 300000)
    ${x}.add(${expr})
    if fav4p >= fav4row.len or fav4row[fav4p] != ',': break
    inc fav4p
fav4expect(fav4row, fav4p, ']')`
          : `var ${x} = ${expr}`)
      );
    })
    .join('\n');
  const replay = `if fav4busy:
${indent(normal)}
fav4busy = true
try:
  let fav4path = fav4os.getEnv("FAST_ANYTHING_INPUT")
  fav4require(fav4os.getFileSize(fav4path) <= 16777216)
  for fav4row in lines(fav4path):
    fav4require(fav4row.len <= 2097152 and fav4count < 48)
    var fav4p = 0
    fav4expect(fav4row, fav4p, '[')
${indent(read, 4)}
    fav4expect(fav4row, fav4p, ']')
    fav4require(fav4p == fav4row.len)
    ${run(actual)}
    var fav4line = "{"
${indent(emit(site, actual, false), 4)}
    fav4save(fav4line, 33554432)
  fav4require(fav4count > 0)
except CatchableError:
  quit(1)
quit(0)`;
  return (
    text.slice(0, site.start) +
    common +
    (mode === 'replay' ? reader : '') +
    '\n' +
    original +
    '\n' +
    site.header +
    '\n' +
    indent(mode === 'record' ? record : replay) +
    '\n' +
    original +
    ' =' +
    text.slice(site.end)
  );
}
