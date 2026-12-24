import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { dart } from '../dist/calls/dart.js';

const discover = (text, file = 'main.dart') => dart.discover(text, file);
const find = (text, name, file) => discover(text, file).find((b) => b.name === name);
const probe = (text, name, mode, file = 'main.dart') =>
  dart.instrument(text, file, find(text, name, file), mode);

const program = String.raw`#!/usr/bin/env dart
import 'dart:math' as math;
import 'dart:typed_data';

/// Mutates its argument.
void sortValues(List<int> values) {
  values.sort();
}

List<String> repeatLabel(String word, {required int times, String suffix = ''}) =>
    List.filled(times, '$word$suffix');

int depth(int n) => n == 0 ? 0 : depth(n - 1) + 1;

double weigh(List<int> values, [double weight = 0.5, bool negate = false]) {
  var total = 0.0;
  for (final value in values) {
    total += value * weight;
  }
  return negate ? -total : total;
}

@pragma('vm:never-inline')
int scale(int value, int factor) => value * factor;

int appendSum(List<int> values) {
  final total = values.fold<int>(0, (sum, item) => sum + item);
  values.add(total);
  return total;
}

int head(List<int> values) => values.first;

int largest(List<int> left, List<int> right) =>
    math.max(left.fold<int>(0, math.max), right.fold<int>(0, math.max));

int tick(int value) => value;

double echo(double value) => value;

void main() {
  final data = [3, 1, 2];
  sortValues(data);
  print(data);
  print(repeatLabel('a"\n\$', times: 2).length);
  print(depth(40));
  print(weigh([1, 2, 3]));
  print(scale(1 << 52, 4));
  print(scale(1 << 60, 1));
  print(appendSum([1, 2]));
  try {
    head([]);
  } on StateError {
    print('empty');
  }
  print(head([7]));
  print(largest(data, data));
  print(largest(Uint8List.fromList([9]), [4]));
  print(largest([5], [6]));
  var ticks = 0;
  for (var i = 0; i < 40; i++) {
    ticks += tick(i);
  }
  print(ticks);
  print(echo(-0.0));
}
`;

const output = [
  '[1, 2, 3]',
  '2',
  '40',
  '3.0',
  '18014398509481984',
  '1152921504606846976',
  '3',
  'empty',
  '7',
  '3',
  '9',
  '6',
  '780',
  '-0.0',
];
const lines = (count) =>
  output
    .slice(0, count)
    .map((line) => line + '\n')
    .join('');

const statistics = `// Shared statistics.
library;

import 'dart:math';

int spread(List<int> values) {
  if (values.isEmpty) return 0;
  return values.reduce(max) - values.reduce(min);
}
`;

test('discovers top-level functions and their shapes', () => {
  assert.deepEqual(find(statistics, 'spread', 'lib/stats.dart'), {
    name: 'spread',
    line: 6,
    parameters: ['ints'],
    signature: 'intspread(List<int>values)',
  });
  const text = `import 'dart:io';

@pragma('vm:prefer-inline')
@Deprecated('x) {')
int mix(int a, double b, bool c, String d) => a;

List<int> many(final List<int> a, List < String > b, [int c = 3, String d = ',]){']) {
  return a;
}

String? named(String a, {required int b, bool c = false,}) => null;
void reorder(List<int> values) {}
`;
  assert.deepEqual(
    discover(text).map((b) => [b.name, b.line, b.parameters]),
    [
      ['mix', 5, ['int', 'float', 'bool', 'string']],
      ['many', 7, ['ints', 'strings', 'int', 'string']],
      ['named', 11, ['string', 'int', 'bool']],
      ['reorder', 12, ['ints']],
    ],
  );
  assert.deepEqual(
    discover(program).map((b) => b.name),
    [
      'sortValues',
      'repeatLabel',
      'depth',
      'weigh',
      'scale',
      'appendSum',
      'head',
      'largest',
      'tick',
      'echo',
    ],
  );
});

test('ignores unsupported or doubtful declarations', () => {
  const rejected = [
    'class C { static int f(int x) => x; }',
    'extension on int { int f(int x) => x; }',
    'void main() { int f(int x) => x; }',
    'int f() => 1;',
    'void f(int x) { print(x); }',
    'Future<int> f(int x) async => x;',
    'int f(int x) async => x;',
    'Iterable<int> f(int x) sync* { yield x; }',
    'T f<T>(T x) => x;',
    'int f<T>(int x) => x;',
    'int f(List x) => 1;',
    'int f(List<double> x) => 1;',
    'int f(int? x) => x ?? 0;',
    'int f({int? x}) => x ?? 0;',
    'int f(x) => 1;',
    'int f(int _) => 1;',
    'int f(int Function(int) x) => x(1);',
    'f(int x) => x;',
    'dynamic f(int x) => x;',
    'Map<String, int> f(int x) => {};',
    'external int f(int x);',
    'typedef int F(int x);',
    'int main(List<String> args) => 0;',
    'int f(int x) => x;\nint f(String y) => 0;',
    'int f(int x) { Future(() {}); return x; }',
    "part of 'a.dart';\nint f(int x) => x;",
    "import 'dart:isolate';\nint f(int x) => x;",
    "import 'dart:html';\nint f(int x) => x;",
    'class String {}\nint f(int x) => x;',
    '// @dart=2.9\nint f(int x) => x;',
    '// int f(int x) => x;',
    '/* /* nested */ int f(int x) => x; */',
    "var s = 'int f(int x) => x;';",
    'var s = """\nint f(int x) => x;\n""";',
    "var s = r'\\';\nvar t = '${'}'} int f(int x) => x;';",
    'int f(int x) {',
  ];
  for (const text of rejected) assert.deepEqual(discover(text), [], text);
  assert.deepEqual(discover(program, 'main.ts'), []);
});

test('is not confused by braces in literals and comments', () => {
  const text = [
    'var a = "}${[\'{\'].join()}";',
    "var b = '''{",
    "''';",
    "var c = r'{\\';",
    '/* } /* { */ */',
    'int real(int x) => x;',
  ].join('\n');
  assert.deepEqual(
    discover(text).map((b) => [b.name, b.line]),
    [['real', 6]],
  );
});

test('keeps signatures stable across formatting and body changes only', () => {
  const short = find('int f(List<int> x) => x.length;', 'f');
  const long = find('int f(\n  List<int> x, // ids\n) {\n  return x.length + 0;\n}', 'f');
  const changed = 'int f(List<String> x) => x.length;';
  assert.equal(short.signature, long.signature);
  assert.notEqual(short.signature, find(changed, 'f').signature);
  assert.equal(dart.instrument(changed, 'main.dart', short, 'record'), undefined);
});

test('renames the original and adds prefixed imports and a wrapper', () => {
  const target = find(program, 'sortValues');
  for (const mode of ['record', 'replay']) {
    const probed = probe(program, 'sortValues', mode);
    assert.ok(probed.startsWith("#!/usr/bin/env dart\nimport 'dart:convert' as __fa_convert;\n"), mode);
    const restored = probed.replace(/^import '[^']+' as __fa_\w+;\n/gm, '').replace('__fa_original_', '');
    assert.ok(restored.startsWith(program), mode);
    assert.ok(probed.includes('\nvoid sortValues(List<int> values) {\n'));
    assert.equal(probed.includes('as __fa_typed;'), mode === 'record');
    assert.deepEqual(discover(probed), []);
    assert.equal(dart.instrument(probed, 'main.dart', target, mode), undefined);
    const crlf = program.replaceAll('\n', '\r\n');
    assert.doesNotMatch(probe(crlf, 'sortValues', mode), /(?<!\r)\n/);
    assert.match(
      probe(program, 'repeatLabel', mode),
      /__fa_original_repeatLabel\([\w]+, times: \w+, suffix: \w+\)/,
    );
    const library = probe(statistics, 'spread', mode, 'lib/stats.dart');
    const added = library.indexOf('as __fa_convert;');
    assert.ok(added > library.indexOf('library;'));
    assert.ok(added < library.indexOf("import 'dart:math';"));
  }
});

/** A Dart 3 command. Flutter on Windows puts only a batch file on PATH. */
function findDart() {
  const candidates = [process.env.DART, 'dart'];
  if (process.platform === 'win32')
    for (const dir of (process.env.PATH ?? '').split(delimiter))
      if (dir && existsSync(join(dir, 'dart.bat')))
        candidates.push(join(dir, 'cache', 'dart-sdk', 'bin', 'dart.exe'));
  return candidates.find((command) => {
    if (!command) return false;
    const ran = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 60_000 });
    return ran.status === 0 && /Dart SDK version: [3-9]\./.test(ran.stdout + ran.stderr);
  });
}

const sdk = findDart();
const options = { skip: !sdk && 'Dart 3 SDK not found', timeout: 900_000 };

/** Write the files to a temporary project; return a runner for `dart <entry>`. */
function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'fa-dart-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return (entry, input = '') => {
    const result = join(root, 'output.jsonl');
    const cases = join(root, 'input.jsonl');
    rmSync(result, { force: true });
    writeFileSync(cases, input);
    const env = { ...process.env, FAST_ANYTHING_OUTPUT: result, FAST_ANYTHING_INPUT: cases };
    const ran = spawnSync(sdk, [entry], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
    const written = existsSync(result) ? readFileSync(result, 'utf8') : '';
    return {
      status: ran.status,
      stdout: ran.stdout?.replaceAll('\r\n', '\n'),
      stderr: ran.stderr,
      records: written
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    };
  };
}

const observed = ({ args, value, after }) => ({ args, value, after });

test('records real calls and mutation without changing the workload', options, (t) => {
  const record = (name) => {
    const ran = project(t, { 'main.dart': probe(program, name, 'record') })('main.dart');
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, lines(output.length), name);
    assert.ok(ran.records.every((r) => Number.isInteger(r.ns) && r.ns >= 0));
    return ran.records.map(observed);
  };
  const one = (args, value, after = args) => [{ args, value, after }];
  assert.deepEqual(record('sortValues'), one([[3, 1, 2]], null, [[1, 2, 3]]));
  assert.deepEqual(record('repeatLabel'), one(['a"\n$', 2, ''], ['a"\n$', 'a"\n$']));
  assert.deepEqual(record('depth'), one([40], 40));
  assert.deepEqual(record('weigh'), one([[1, 2, 3], 0.5, false], 3));
  // Wide results become strings; a call with a wide argument is skipped.
  assert.deepEqual(record('scale'), one([2 ** 52, 4], '18014398509481984'));
  assert.deepEqual(record('appendSum'), one([[1, 2]], 3, [[1, 2, 3]]));
  // A throwing call is not recorded and does not block the next one.
  assert.deepEqual(record('head'), one([[7]], 7));
  // Aliased and typed lists are skipped.
  assert.deepEqual(record('largest'), one([[5], [6]], 6));
  const ticks = record('tick');
  assert.equal(ticks.length, 16);
  assert.ok(ticks.every((r, i) => r.args[0] === i && r.value === i));
  assert.deepEqual(record('echo'), one([-0], -0));
});

test('replays typed cases and stops before the rest of the workload', options, (t) => {
  const replay = (name, input, records, reached) => {
    const run = project(t, { 'main.dart': probe(program, name, 'replay') });
    const ran = run('main.dart', input);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, lines(reached), name);
    assert.deepEqual(ran.records, records);
    return run;
  };
  const failsClosed = (run, input) => {
    const ran = run('main.dart', input);
    assert.notEqual(ran.status, 0, input);
    assert.deepEqual(ran.records, [], input);
  };
  const sort = replay(
    'sortValues',
    '[[5,4]]\n[[]]\n',
    [
      { value: null, after: [[4, 5]] },
      { value: null, after: [[]] },
    ],
    0,
  );
  for (const invalid of ['[["x"]]\n', '[[1],2]\n', '[[1.5]]\n', 'exit(0)\n']) failsClosed(sort, invalid);
  replay(
    'repeatLabel',
    '["é",3,"!"]\n["-0",1,""]\n',
    [
      { value: ['é!', 'é!', 'é!'], after: ['é', 3, '!'] },
      { value: ['-0'], after: ['-0', 1, ''] },
    ],
    1,
  );
  replay('depth', '[3]\n', [{ value: 3, after: [3] }], 2);
  replay(
    'weigh',
    '[[4],0.25,true]\n[[2],1,false]\n',
    [
      { value: -1, after: [[4], 0.25, true] },
      { value: 2, after: [[2], 1, false] },
    ],
    3,
  );
  replay('appendSum', '[[2,2]]\n', [{ value: 4, after: [[2, 2, 4]] }], 6);
  const first = replay('head', '[[8]]\n', [{ value: 8, after: [[8]] }], 7);
  // The workload's own `on StateError` must not swallow a failing case.
  failsClosed(first, '[[]]\n');
  replay(
    'echo',
    '[-0]\n[0]\n',
    [
      { value: -0, after: [-0] },
      { value: 0, after: [0] },
    ],
    13,
  );
});

test('probes a CRLF library file through the original entry point', options, (t) => {
  const source = statistics.replaceAll('\n', '\r\n');
  const entry = `import '../lib/stats.dart';

void main() {
  print(spread([4, 9, 1]));
}
`;
  const run = (mode, input) => {
    const probed = probe(source, 'spread', mode, 'lib/stats.dart');
    const ran = project(t, { 'lib/stats.dart': probed, 'bin/main.dart': entry })('bin/main.dart', input);
    assert.equal(ran.status, 0, ran.stderr);
    return ran;
  };
  const recorded = run('record');
  assert.equal(recorded.stdout, '8\n');
  assert.deepEqual(recorded.records.map(observed), [{ args: [[4, 9, 1]], value: 8, after: [[4, 9, 1]] }]);
  const replayed = run('replay', '[[1,2,1]]\n');
  assert.equal(replayed.stdout, '');
  assert.deepEqual(replayed.records, [{ value: 1, after: [[1, 2, 1]] }]);
});

test('methods and functions over the file’s own plain classes', () => {
  const text = `class Card {
  final String id;
  int rank;
  Card(this.id, {required this.rank});
  int weight(int factor) => rank * factor;
}

class Deck {
  final List<Card> cards;
  Deck(this.cards);
  int size() => cards.length;
}

class Special extends Card {
  Special(String id) : super(id, rank: 0);
  int twice(int x) => x * 2;
}

int best(List<Card> cards, Deck deck) => cards.length + deck.size();
`;
  assert.deepEqual(
    discover(text).map((b) => [b.name, b.parameters]),
    [
      ['Card.weight', ['json', 'int']],
      ['Deck.size', ['json']],
      ['best', ['json', 'json']],
    ],
  );
});
