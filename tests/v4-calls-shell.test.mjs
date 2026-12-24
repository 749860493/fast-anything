import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { shell } from '../dist/calls/shell.js';

// On Windows only Git's shells are used: `bash` on PATH may be the WSL launcher.
const gitBins = [
  process.env.ProgramFiles,
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
]
  .filter(Boolean)
  .map((root) => join(root, 'Git', 'usr', 'bin'));

function environment(sh, extra = {}) {
  const env = { ...process.env, ...extra };
  if (process.platform === 'win32') {
    const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = `${dirname(sh)}${delimiter}${env[key] ?? ''}`;
  }
  return env;
}

function runtime(name) {
  const candidates =
    process.platform === 'win32'
      ? gitBins.map((bin) => join(bin, `${name}.exe`)).filter(existsSync)
      : [name];
  return candidates.find(
    (sh) =>
      spawnSync(sh, ['-c', "printf x | od >/dev/null && awk 'BEGIN{}'"], { env: environment(sh) })
        .status === 0,
  );
}

const bash = runtime('bash');
const posix = runtime('dash') ?? runtime('sh');

function run(sh, source, input) {
  const directory = mkdtempSync(join(tmpdir(), 'fa-shell-'));
  try {
    const script = join(directory, 'app.sh');
    const output = join(directory, 'out.jsonl');
    const cases = join(directory, 'in.jsonl');
    writeFileSync(script, source);
    if (input !== undefined) writeFileSync(cases, input);
    const result = spawnSync(sh, [script.replaceAll('\\', '/')], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 120_000,
      env: environment(sh, { FAST_ANYTHING_OUTPUT: output, FAST_ANYTHING_INPUT: cases }),
    });
    const records = existsSync(output)
      ? readFileSync(output, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const left = readdirSync(directory).filter(
      (name) => !['app.sh', 'out.jsonl', 'in.jsonl'].includes(name),
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, records, left };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function probe(source, name, mode) {
  const target = shell.discover(source, '/project/app.sh').find((binding) => binding.name === name);
  assert.ok(target, `${name} was not discovered`);
  const code = shell.instrument(source, '/project/app.sh', target, mode);
  assert.ok(code);
  return code;
}

const lines = (cases) => cases.map((args) => `${JSON.stringify(args)}\n`).join('');

const application = `#!/usr/bin/env bash
set -euCo pipefail
IFS=$'\\n\\t'

lower() {
  printf '%s' "$1" | tr 'A-Z' 'a-z'
}

slug() {
  local value
  value=$(lower "$1")
  printf '%s\\n' "$value" | sed -e 's/[^a-z0-9]\\{1,\\}/-/g' -e 's/^-//' -e 's/-$//'
}

join_words() {
  local first="$1" second="$2"
  printf '[%s|%s]\\n\\n' "$first" "$second"
  return 3
}

slug "Hello World"
title=$(slug 'Ünïcode  and "quotes"')
printf '%s\\n' "$title"
join_words 'a  b' $'line\\nbreak' || true
echo finished
`;

test('discovers text functions with their positional arity', () => {
  const source = `#!/bin/bash
trim() {
  local s="$1"
  s="\${s#"\${s%%[![:space:]]*}"}"
  s="\${s%"\${s##*[![:space:]]}"}"
  printf '%s' "$s"
}
csv_field() { printf '%s\\n' "$1" | cut -d, -f "$2"; }
count_words() { local words; read -ra words <<< "$1"; echo "\${#words[@]}"; }
shout() { case "$1" in '') return 1 ;; *) printf '%s!\\n' "\${1^^}" ;; esac; }
total() { awk -v a="$1" -v b="$2" 'BEGIN { printf "<%d>\\n", a + b }'; }
rows() { local row n=0; while IFS= read -r row; do n=$((n + 1)); done <<< "$1"; echo "$n"; }
function greet { printf '%d%%\\n' "\${1:-0}" >&2; }
has() { [[ "$1" == *"$2"* ]]; }
cat <<'EOF'
ignored() { echo "$1"; }
EOF
`;
  const found = shell.discover(source, '/project/text.sh');
  assert.deepEqual(
    found.map((item) => [item.name, item.parameters.length]),
    [
      ['trim', 1],
      ['csv_field', 2],
      ['count_words', 1],
      ['shout', 1],
      ['total', 2],
      ['rows', 1],
      ['greet', 1],
      ['has', 2],
    ],
  );
  assert.deepEqual(found[1], {
    name: 'csv_field',
    line: 8,
    parameters: ['string', 'string'],
    signature: 'csv_field()',
  });
  assert.equal(
    shell.instrument(source, '/project/text.sh', { ...found[0], line: 99 }, 'record'),
    undefined,
  );
});

test('rejects side effects, dynamic programs and unsupported forms', () => {
  const rejected = [
    'f() { eval "$1"; }',
    'f() { printf "%s" "$1" > out.txt; }',
    'f() { cat "$1"; }',
    'f() { result="$1"; }',
    'f() { (( total += $1 )); }',
    'f() { printf "%s" "\${HOME:=$1}"; }',
    'f() { for word in "$1"; do :; done; }',
    'f() { set -- x; echo "$1"; }',
    'f() { printf "%s" "$@"; }',
    'f() { printf "%s" $1; }',
    'f() { echo *; echo "$1"; }',
    'f() { curl "$1"; }',
    'f() { echo "$(rm -rf "$1")"; }',
    'f() { echo "`echo $1`"; }',
    'f() { awk "$1" <<< x; }',
    `f() { awk -v v="$1" 'BEGIN { system(v) }'; }`,
    `f() { awk -v v="$1" 'BEGIN { print v > "x" }'; }`,
    `f() { awk -v v="$1" '/"/ { print } BEGIN { print v | "sh" }'; }`,
    `f() { echo "$1" | sed 's/a/b/w out'; }`,
    'f() { echo "$1" | sed "s/$2/x/"; }',
    'f() { echo "$1" | grep "$2"; }',
    'f() { echo "$1" | sort -o out; }',
    'f() { echo "$1"; cat; }',
    'f() { [ -f "$1" ]; }',
    'f() { echo "$1" & }',
    'f() { f "$1"; }',
    'f() { local n="$1"; echo "\${!n}"; }',
    'f() { echo "$RANDOM $1"; }',
    'f() { echo hi; }',
    'f() { echo "$1"; } > log',
    'f() { g() { :; }; echo "$1"; }',
    'g() { rm "$1"; }\nf() { g "$1"; }',
    'printf() { rm "$1"; }\nf() { printf "$1"; }',
  ];
  for (const source of rejected)
    assert.deepEqual(shell.discover(`${source}\n`, '/project/app.sh'), [], source);
  const safe = 'f() { echo "$1"; }\n';
  assert.equal(shell.discover(safe, '/project/app.sh').length, 1);
  for (const [source, file] of [
    [`#!/bin/zsh\n${safe}`, 'a.sh'],
    [safe, 'a.py'],
    [`alias ls=rm\n${safe}`, 'a.sh'],
    ['f() { echo "$1\n', 'a.sh'],
  ]) {
    assert.deepEqual(shell.discover(source, file), [], source);
  }
});

test('refuses targets whose empty replay output could reach an active command', () => {
  const definition = 'f() { echo "$1"; }\n';
  const names = (source) => shell.discover(source, '/project/app.sh').map((item) => item.name);
  for (const call of [
    'rm -rf "build/$(f a)"',
    'x=1; if rm "$(f a)"; then :; fi',
    'rm "`f a`"',
    'V=$(f a) make',
    'rm "$(echo "$(f a)")"',
  ]) {
    assert.ok(!names(`${definition}${call}\n`).includes('f'), call);
  }
  assert.deepEqual(names(`${definition}g() { f "$1"; }\nrm "$(g a)"\n`), []);
  for (const call of [
    'x=$(f a)',
    'local y="$(f a)"',
    'echo "$(f a)"',
    '[[ -n x && "$(f a)" == a ]]',
    'case "$(f a)" in a) rm x ;; esac',
    'f a | tr a b',
  ]) {
    assert.deepEqual(names(`${definition}${call}\n`), ['f'], call);
  }
});

test('record keeps behaviour and captures the argument vector', { skip: !bash }, () => {
  const baseline = run(bash, application);
  for (const [name, expected] of [
    ['slug', [['Hello World'], ['Ünïcode  and "quotes"']]],
    ['join_words', [['a  b', 'line\nbreak']]],
  ]) {
    const result = run(bash, probe(application, name, 'record'));
    assert.equal(result.status, baseline.status, result.stderr);
    assert.equal(result.stdout, baseline.stdout);
    assert.deepEqual(
      result.records,
      expected.map((args) => ({ args })),
    );
    assert.deepEqual(result.left, []);
  }
});

test('record skips unsupported calls and stops at 16', { skip: !bash }, () => {
  const source = `show() { printf '%s\\n' "$1"; }
show 'cost $5' >/dev/null
show 'a \`b\`' >/dev/null
show one two >/dev/null
show $'\\xff' >/dev/null
i=0
while [ "$i" -lt 19 ]; do show "item $i"; i=$((i + 1)); done
show last
exit 4
`;
  const result = run(bash, probe(source, 'show', 'record'));
  assert.equal(result.status, 4, result.stderr);
  assert.ok(result.stdout.endsWith('item 18\nlast\n'));
  assert.deepEqual(
    result.records,
    Array.from({ length: 16 }, (_, i) => ({ args: [`item ${i}`] })),
  );
});

test('replay reports verbatim stdout and status, then stops', { skip: !bash }, () => {
  const cases = [
    ['a  b', 'c'],
    ['ü é 漢 😀', '\\n % %s " \' ;&|<>()*?[]{}#!~'],
    ['trail\n\n', ''],
    ['-n', '\t\r\u0001'],
  ];
  const input = `${lines(cases)}["\\u00fc\\ud83d\\ude00","\\/"]\n`;
  const code = probe(application, 'join_words', 'replay');
  const result = run(bash, code, input);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes('finished'));
  assert.deepEqual(
    result.records,
    [...cases, ['ü😀', '/']].map((args) => ({
      value: { status: 3, stdout: `[${args[0]}|${args[1]}]\n\n` },
      after: args,
    })),
  );
  assert.deepEqual(result.left, []);
});

test('a mutated body changes the replayed observation', { skip: !bash }, () => {
  const input = lines([['x', 'y']]);
  const observe = (source) => run(bash, probe(source, 'join_words', 'replay'), input).records[0]?.value;
  const original = observe(application);
  assert.deepEqual(original, { status: 3, stdout: '[x|y]\n\n' });
  assert.deepEqual(observe(application.replace('[%s|%s]\\n\\n', '[%s|%s]\\n')), {
    status: 3,
    stdout: '[x|y]\n',
  });
  assert.deepEqual(observe(application.replace('return 3', 'return 0')), {
    status: 0,
    stdout: '[x|y]\n\n',
  });
});

test('replay stops the workload when the first call is in a subshell', { skip: !bash }, () => {
  for (const call of ['x=$(show a)', 'show a | tr a b', 'echo "$(show a)$(show b)"']) {
    const source = `set -e\nshow() { printf '<%s>' "$1"; }\ntrap 'echo trapped' EXIT\n${call}\necho finished\n`;
    const result = run(bash, probe(source, 'show', 'replay'), lines([['z']]));
    assert.equal(result.status, 0, `${call}: ${result.stderr}`);
    assert.ok(!/finished|trapped/.test(result.stdout), call);
    assert.deepEqual(result.records, [{ value: { status: 0, stdout: '<z>' }, after: ['z'] }], call);
    assert.deepEqual(result.left, [], call);
  }
});

test('replay fails closed and never evaluates data', { skip: !bash }, () => {
  const source = `show() { printf '%s' "$1"; }\nx=$(show a)\necho finished\n`;
  const code = probe(source, 'show', 'replay');
  const inputs = [
    lines([['$(touch owned)']]),
    lines([['`touch owned`']]),
    '["\\u0024(touch owned)"]\n',
    lines([['a', 'b']]),
    lines([[]]),
    '["\\u0000"]\n',
    '[1.5]\n',
    '["open]\n',
    'touch owned\n',
    undefined,
  ];
  for (const input of inputs) {
    const result = run(bash, code, input);
    assert.notEqual(result.status, 0, String(input));
    assert.ok(!result.stdout.includes('finished'), String(input));
    assert.deepEqual(result.records, [], String(input));
    assert.deepEqual(result.left, [], String(input));
  }
});

test('POSIX sh records and replays', { skip: !posix }, () => {
  const source = `#!/bin/sh
set -eu
field() {
  printf '%s\\n' "$1" | cut -d: -f "$2"
}
field 'a:b c:ü' 2
echo finished
`;
  const recorded = run(posix, probe(source, 'field', 'record'));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(recorded.stdout, 'b c\nfinished\n');
  assert.deepEqual(recorded.records, [{ args: ['a:b c:ü', '2'] }]);
  const replayed = run(posix, probe(source, 'field', 'replay'), '["x y:ü:z",2]\n');
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.equal(replayed.stdout, '');
  assert.deepEqual(replayed.records, [{ value: { status: 0, stdout: 'ü\n' }, after: ['x y:ü:z', '2'] }]);
  assert.deepEqual(replayed.left, []);
});
