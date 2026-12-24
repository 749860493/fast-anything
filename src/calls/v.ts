import { systemAdapter, type Site } from './systems/source.js';

const common = String.raw`
struct Fav4Out {
mut:
    parts []string
    bad bool
}

fn (mut out Fav4Out) number(n i64, input bool) {
    if n < -9007199254740991 || n > 9007199254740991 {
        if input { out.bad = true }
        out.parts << '"' + n.str() + '"'
    } else {
        out.parts << n.str()
    }
}

fn (mut out Fav4Out) save(limit int) bool {
    if out.bad { return false }
    path := fav4os.getenv('FAST_ANYTHING_OUTPUT')
    row := out.parts.join('') + '\n'
    if row.len > limit || (fav4os.exists(path) && fav4os.file_size(path) > u64(limit - row.len)) { return false }
    mut file := fav4os.open_file(path,'a',0o600) or { return false }
    defer { file.close() }
    wrote := file.write_string(row) or { return false }
    return wrote == row.len
}
`;

const reader = String.raw`
struct Fav4Reader {
    line string
mut:
    pos int
}
fn (mut r Fav4Reader) expect(ch u8) {
    if r.pos >= r.line.len || r.line[r.pos] != ch { exit(1) }
    r.pos++
}
fn (mut r Fav4Reader) number(narrow bool) i64 {
    start := r.pos
    if r.pos < r.line.len && r.line[r.pos] == 45 { r.pos++ }
    digits := r.pos
    for r.pos < r.line.len && r.line[r.pos] >= 48 && r.line[r.pos] <= 57 { r.pos++ }
    if r.pos == digits || r.pos - digits > 16 || (r.pos > digits + 1 && r.line[digits] == 48) { exit(1) }
    n := r.line[start..r.pos].i64()
    if n < -9007199254740991 || n > 9007199254740991 || (narrow && (n < -2147483648 || n > 2147483647)) { exit(1) }
    return n
}
`;

function emit(site: Site, names: string[], input: boolean) {
  const put = (x: string) => `fav4out.number(i64(${x}),${input})`;
  const entries = site.args.map(({ vector }, i) => {
    const x = names[i]!;
    return (
      (i ? "fav4out.parts << ','\n" : '') +
      (vector
        ? `
fav4out.parts << '['
if ${x}.len > 300000 {
    fav4out.bad = true
} else {
    for fav4i, fav4n in ${x} {
        if fav4i > 0 { fav4out.parts << ',' }
        ${put('fav4n')}
    }
}
fav4out.parts << ']'`
        : put(x))
    );
  });
  if (input) return [`fav4out.parts << '{"args":['`, ...entries, `fav4out.parts << ']'`].join('\n');
  return [
    `fav4out.parts << '"value":'`,
    site.result ? put('fav4value') : `fav4out.parts << 'null'`,
    `fav4out.parts << ',"after":['`,
    ...entries,
    `fav4out.parts << ']}'`,
  ].join('\n');
}

export const v = systemAdapter('v', (text, site, mode) => {
  const names = site.args.map((a) => a.name);
  const local = names.map((_, i) => 'fav4a' + i);
  const run = (args: string[]) =>
    `${site.result ? 'fav4value := ' : ''}${site.binding.name}(${args.map((x, i) => (site.args[i]?.mutable ? 'mut ' + x : x)).join(',')})`;
  const record = String.raw`
    fav4path := fav4os.getenv('FAST_ANYTHING_OUTPUT')
    fav4previous := fav4os.read_file(fav4path) or { '' }
    if fav4previous.len < 8388608 && fav4previous.count('\n') < 16 {
        mut fav4out := Fav4Out{}
        ${emit(site, names, true)}
        if fav4out.parts.join('').len - 8 > 2097152 { fav4out.bad = true }
        ${run(names)}
        fav4out.parts << ','
        ${emit(site, names, false)}
        fav4out.save(8388608)
        return ${site.result ? 'fav4value' : ''}
    }
`;
  const read = site.args
    .map(({ vector, type }, i) => {
      const x = local[i]!,
        value = `${type}(fav4r.number(${type === 'int'}))`;
      return (
        (i ? 'fav4r.expect(44)\n' : '') +
        (vector
          ? `
mut ${x} := []${type}{}
fav4r.expect(91)
if fav4r.pos < fav4row.len && fav4row[fav4r.pos] != 93 {
    for {
        if ${x}.len >= 300000 { exit(1) }
        ${x} << ${value}
        if fav4r.pos >= fav4row.len || fav4row[fav4r.pos] != 44 { break }
        fav4r.pos++
    }
}
fav4r.expect(93)`
          : `${x} := ${value}`)
      );
    })
    .join('\n');
  const replay = `
    fav4path := fav4os.getenv('FAST_ANYTHING_INPUT')
    if fav4os.file_size(fav4path) > 16777216 { exit(1) }
    fav4data := fav4os.read_file(fav4path) or { exit(1) }
    fav4lines := fav4data.split_into_lines()
    if fav4lines.len < 1 || fav4lines.len > 48 { exit(1) }
    for fav4row in fav4lines {
        if fav4row.len < 1 || fav4row.len > 2097152 { exit(1) }
        mut fav4r := Fav4Reader{line:fav4row}
        fav4r.expect(91)
        ${read}
        fav4r.expect(93)
        if fav4r.pos != fav4row.len { exit(1) }
        ${run(local)}
        mut fav4out := Fav4Out{}
        fav4out.parts << '{'
        ${emit(site, local, false)}
        if !fav4out.save(33554432) { exit(1) }
    }
    exit(0)
`;
  // A process-local marker avoids requiring V's -enable-globals option.
  const body = `
if fav4os.getenv('FAST_ANYTHING_V_ACTIVE') == '' {
    fav4os.setenv('FAST_ANYTHING_V_ACTIVE','1',true)
    defer { fav4os.unsetenv('FAST_ANYTHING_V_ACTIVE') }
    if fav4os.getenv('FAST_ANYTHING_V_ACTIVE') != '1' { exit(1) }
    ${mode === 'record' ? record : replay}
}
`;
  const hasOS = /^\s*import\s+os\s*$/m.test(site.mask);
  const code = (s: string) => (hasOS ? s.replaceAll('fav4os.', 'os.') : s);
  return (
    text.slice(0, site.prefix) +
    (hasOS ? '' : 'import os as fav4os\n') +
    text.slice(site.prefix, site.body) +
    code(body) +
    text.slice(site.body) +
    code(common + (mode === 'replay' ? reader : ''))
  );
});
