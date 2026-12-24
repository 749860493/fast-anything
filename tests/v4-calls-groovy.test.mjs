import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groovy } from '../dist/calls/groovy.js';

const names = (text) => groovy.discover(text, 'Program.groovy').map((b) => b.name);

test('discovers script methods with typed and def parameters', () => {
  const text = [
    '#!/usr/bin/env groovy',
    'def loose(items, def extra) { items }',
    'static long typed(int a, long[] b, final List<Integer> c, List<String> d, boolean e, String f) { a }',
    'private void mutate(Map<String, Integer> counts, String[] words) {}',
    'List<Integer> twice(List values) { values.collect { it * 2 } }',
    'int[] same(Long n, int[] ids) throws IllegalStateException { ids }',
  ].join('\n');
  const found = groovy.discover(text, 'Program.groovy');
  assert.deepEqual(
    found.map((b) => [b.name, b.line, b.parameters]),
    [
      ['loose', 2, ['json', 'json']],
      ['typed', 3, ['int', 'ints', 'ints', 'strings', 'bool', 'string']],
      ['mutate', 4, ['json', 'strings']],
      ['twice', 5, ['json']],
      ['same', 6, ['int', 'ints']],
    ],
  );
  assert.deepEqual(groovy.languages, ['groovy']);
  // The body and layout do not take part in the signature.
  const moved = text.replace(
    'def loose(items, def extra) { items }',
    'def  loose( items,def extra ){ extra }',
  );
  assert.equal(groovy.discover(moved, 'Program.groovy')[0].signature, found[0].signature);
});

test('is not misled by literals, comments, interpolation or division', () => {
  const text = [
    'def quote = /["\'{]/',
    'def text = "${[a: \'}\'].a} {"',
    'def half = 10 / 2 / 1 // } def ghost(x) {',
    '/* def ghost(x) { */',
    "def block = '''",
    'def ghost(x) { }',
    "'''",
    'def real(int x) { "${x / 2}" ==~ /\\d+\\/}/ ? x / 2 : x }',
  ].join('\n');
  assert.deepEqual(names(text), ['real']);
});

test('declines declarations it cannot reproduce faithfully', () => {
  for (const text of [
    'class A { def f(int x) { x } }',
    '@groovy.transform.Memoized\ndef f(int x) { x }',
    '@Memoized def f(int x) { x }',
    'def f(int x) { x }\ndef f(String x) { x }',
    'def f(int x = 1) { x }',
    'def f(double x) { x }',
    'def f(int... x) { x }',
    'def f(Closure c) { c() }',
    'def f(f) { f }',
    'def main(String[] args) {}',
    'f(1) { it }',
    'println f(x) { it }',
    'def s = """\ndef f(int x) { x }\n"""',
    '/*\ndef f(int x) { x }\n*/',
    'def r = /\ndef f(int x) { x }\n/',
    'def r = $/ x /$\ndef f(int x) { x }',
    'def f(int x) { x }\nthis.metaClass.f = { 0 }',
    'import other.List\ndef f(List x) { x }',
    'def f(int x) { x ',
    'def f(int x) { "unterminated }',
  ]) {
    assert.deepEqual(names(text), [], text);
  }
});

test('instruments only the current matching source', () => {
  const text = 'def f(int x) {\r\n  x\r\n}\r\nprintln f(1)\r\n';
  const [binding] = groovy.discover(text, 'Program.groovy');
  for (const mode of ['record', 'replay']) {
    const code = groovy.instrument(text, 'Program.groovy', binding, mode);
    assert.ok(code.startsWith('def f(int x) {\r\n'));
    assert.ok(code.includes('\r\n  x\r\n}\r\nprintln f(1)\r\n'));
    assert.ok(code.includes('class __FaCallsProbe'));
    assert.doesNotMatch(code, /(?<!\r)\n/);
    assert.deepEqual(groovy.discover(code, 'Program.groovy'), []);
  }
  assert.deepEqual(groovy.discover(text, 'Program.java'), []);
  for (const changed of [
    { line: 2 },
    { signature: 'def f' },
    { parameters: ['json'] },
    { parameterLengths: [1] },
  ]) {
    assert.equal(
      groovy.instrument(text, 'Program.groovy', { ...binding, ...changed }, 'record'),
      undefined,
    );
  }
});

const label = 'a "quoted" path \\ ☃🙂\n';
const wide = '9223372036854775807';

const program = `def label = ${JSON.stringify(label)}
def update(int n, int[] ids, List<Integer> seen, def extra, String text, boolean add) {
  if (n == 3) return update(2, ids, seen, extra, text, add)
  if (n == -99) throw new IllegalStateException()
  if (ids.length) ids[0] += n
  if (add) {
    seen.add(n)
    extra << text
  }
  n == 2 ? Long.MAX_VALUE : seen.sum(0)
}
static void tally(Map counts, List<String> words) {
  for (word in words) counts[word] = (counts[word] ?: 0) + 1
}
int[] shared = new int[0]
def same = []
update(0, shared, same, same, '', false)
update(0, shared, [], [], 'x' * 2100000, false)
update(0, shared, [], [1.5], '', false)
try { update(-99, shared, [], [], '', false) } catch (IllegalStateException expected) {}
20.times {
  int[] ids = [-5, 1]
  def seen = [10]
  def extra = ['old']
  assert update(3, ids, seen, extra, label, true) == Long.MAX_VALUE
  assert ids[0] == -3 && seen == [10, 2] && extra == ['old', label]
}
def counts = [a: 1]
tally(counts, ['a', 'b'])
assert counts == [a: 2, b: 1]
println 'done'
`;

// Set GROOVY_CLASSPATH (groovy and groovy-json jars) or GROOVY_HOME, using
// absolute paths. Otherwise a directly executable groovy command is required.
function runtime(cwd, run) {
  const home = process.env.GROOVY_HOME;
  const classpath = process.env.GROOVY_CLASSPATH || (home && join(home, 'lib', '*'));
  const [binary, prefix] = classpath
    ? ['java', ['-cp', classpath, 'groovy.ui.GroovyMain']]
    : ['groovy', []];
  writeFileSync(join(cwd, 'Check.groovy'), 'print groovy.json.JsonOutput.toJson([1])\n');
  const check = run(binary, [...prefix, 'Check.groovy']);
  if (check.status === 0 && check.stdout === '[1]') {
    return [binary, [...prefix, '-c', 'UTF-8', 'Program.groovy']];
  }
}

test('records real calls and replays typed cases with in-place changes', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'fa-groovy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const input = join(cwd, 'input.jsonl'),
    output = join(cwd, 'output.jsonl');
  const env = { ...process.env, FAST_ANYTHING_INPUT: input, FAST_ANYTHING_OUTPUT: output };
  const run = (binary, args) => spawnSync(binary, args, { cwd, env, encoding: 'utf8', timeout: 120_000 });
  const command = runtime(cwd, run);
  if (!command) return t.skip('Groovy runtime with groovy-json unavailable');

  function ok(status = 0) {
    const result = run(...command);
    assert.equal(result.status, status, [result.error, result.stdout, result.stderr].join('\n'));
    return result;
  }
  const rows = () =>
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const write = (text) => writeFileSync(join(cwd, 'Program.groovy'), text);
  write(program);
  const baseline = ok();
  assert.equal(baseline.stdout.trim(), 'done');

  const [update, tally] = groovy.discover(program, 'Program.groovy');
  assert.deepEqual(update.parameters, ['int', 'ints', 'ints', 'json', 'string', 'bool']);
  function prepare(binding, mode, lines = []) {
    write(groovy.instrument(program, 'Program.groovy', binding, mode));
    writeFileSync(input, lines.map((line) => line + '\n').join(''));
    writeFileSync(output, '');
  }
  function same(result) {
    assert.equal(result.stdout, baseline.stdout);
    assert.equal(result.stderr, baseline.stderr);
  }

  // Aliased, oversized, fractional and throwing calls leave no record.
  prepare(update, 'record');
  same(ok());
  const recorded = [3, [-5, 1], [10], ['old'], label, true];
  const expected = { value: wide, after: [3, [-3, 1], [10, 2], ['old', label], label, true] };
  const calls = rows();
  assert.equal(calls.length, 16);
  for (const { ns, ...row } of calls) {
    assert.ok(Number.isSafeInteger(ns) && ns >= 0);
    assert.deepEqual(row, { args: recorded, ...expected });
  }

  const payload = '"\\\n\t\b\f\r\0${exit(2)}; ☃🙂';
  const empty = [-1, [], [], [], '', false];
  prepare(update, 'replay', [
    JSON.stringify(recorded),
    JSON.stringify(empty),
    JSON.stringify([-2, [-1], [3], [[1, { k: null }]], payload, true]),
  ]);
  const replay = ok();
  assert.equal(replay.stdout, '');
  assert.deepEqual(rows(), [
    expected,
    { value: 0, after: empty },
    { value: 1, after: [-2, [-3], [3, -2], [[1, { k: null }], payload], payload, true] },
  ]);

  for (const invalid of [
    '[1,[]]',
    '[',
    JSON.stringify(empty.with(0, -99)),
    JSON.stringify(empty.with(0, 2147483648)),
    JSON.stringify(empty.with(1, [null])),
    JSON.stringify(empty.with(2, [1.5])),
    JSON.stringify(empty) + ';exit(0)',
  ]) {
    writeFileSync(input, invalid + '\n');
    writeFileSync(output, '');
    assert.equal(ok(86).stdout, '', invalid);
    assert.equal(readFileSync(output, 'utf8'), '', invalid);
  }

  prepare(tally, 'record');
  same(ok());
  assert.deepEqual(
    rows().map(({ ns, ...row }) => row),
    [
      {
        args: [{ a: 1 }, ['a', 'b']],
        value: null,
        after: [{ a: 2, b: 1 }, ['a', 'b']],
      },
    ],
  );
  prepare(tally, 'replay', [JSON.stringify([{ x: 2 }, ['x', 'y', 'x']])]);
  assert.equal(ok().stdout, '');
  assert.deepEqual(rows(), [{ value: null, after: [{ x: 4, y: 1 }, ['x', 'y', 'x']] }]);
});
