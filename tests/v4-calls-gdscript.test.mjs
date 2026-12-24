import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gdscript } from '../dist/calls/gdscript.js';
import { answers, compare, records, suite, verifyBaseline } from '../dist/calls/evidence.js';

const lines = (...all) => [...all, ''].join('\n');

const LIB = lines(
  'extends RefCounted',
  '',
  'const LIMIT: int = 100',
  '',
  'static func total(values: Array[int], scale: int = 1) -> int:',
  '\tvar sum: int = 0',
  '\tfor value in values:',
  '\t\tsum += value * scale',
  '\treturn mini(sum, LIMIT)',
  '',
  'func bump(values: Array[int], by: int) -> int:',
  '\tfor i in values.size():',
  '\t\tvalues[i] += by',
  '\treturn values.size()',
  '',
  'func normalize(items: Array[String]) -> Array[String]:',
  '\tvar out: Array[String] = []',
  '\tfor item in items:',
  '\t\tout.append(item.strip_edges().to_lower())',
  '\treturn out',
  '',
  'func checksum(data: PackedInt32Array) -> int:',
  '\tvar sum: int = 0',
  '\tfor value in data:',
  '\t\tsum += value',
  '\treturn sum',
  '',
  'func first(values: Array) -> String:',
  '\treturn str(values[0])',
  '',
  'func widen(value: int) -> int:',
  '\treturn value * 9007199254740991',
  '',
  'func pair(left: Array[int], right: Array[int]) -> int:',
  '\tleft.append(1)',
  '\treturn right.size()',
  '',
  'func fib(n: int) -> int:',
  '\tif n < 2:',
  '\t\treturn n',
  '\tvar previous := fib(n - 1)',
  '\treturn previous + fib(n - 2)',
  '',
  'func is_even(n: int) -> bool: return n % 2 == 0',
);

const SCENE = lines(
  'extends SceneTree',
  '',
  'func _init() -> void:',
  '    print(score([3, 4]))',
  '    quit()',
  '',
  'func score(values: Array[int]) -> int:',
  '    var best: int = 0',
  '    for value in values:',
  '        best = maxi(best, value)',
  '    return best',
);

const driver = (...body) =>
  lines(
    'extends SceneTree',
    '',
    'const Lib = preload("res://lib.gd")',
    '',
    'func _init() -> void:',
    '\tvar lib := Lib.new()',
    ...body.map((line) => `\t${line}`),
    '\tFileAccess.open("res://continued", FileAccess.WRITE)',
    '\tquit()',
  );

const godot = (process.env.GODOT_BIN ? [process.env.GODOT_BIN] : ['godot4', 'godot']).find((exe) =>
  /^4\./m.test(spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 30000 }).stdout ?? ''),
);
const runtime = (title, fn) => test(title, { skip: !godot && 'requires Godot 4 (set GODOT_BIN)' }, fn);

const root = mkdtempSync(join(tmpdir(), 'fa-calls-gd-'));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

function probe(source, name, mode, file = 'lib.gd') {
  const target = gdscript.discover(source, file).find((binding) => binding.name === name);
  assert.ok(target, `${name} should be discovered`);
  const probed = gdscript.instrument(source, file, target, mode);
  assert.ok(probed);
  return probed;
}

function run(files, input) {
  const dir = mkdtempSync(join(root, 'case-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const project =
    'config_version=5\n\n[debug]\n\nfile_logging/enable_file_logging=false\nfile_logging/enable_file_logging.pc=false\n';
  for (const [name, text] of Object.entries({ 'project.godot': project, ...files }))
    writeFileSync(join(dir, name), text);
  const output = join(dir, 'out.jsonl');
  const inputFile = join(dir, 'in.jsonl');
  if (input !== undefined) writeFileSync(inputFile, input);
  const done = spawnSync(godot, ['--headless', '--path', dir, '--script', 'res://main.gd'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      // Keep Godot's user data inside the temporary directory.
      APPDATA: home,
      HOME: home,
      XDG_DATA_HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      FAST_ANYTHING_OUTPUT: output,
      FAST_ANYTHING_INPUT: inputFile,
    },
  });
  const data = existsSync(output) ? readFileSync(output, 'utf8') : '';
  return {
    status: done.status,
    stdout: done.stdout,
    stderr: done.stderr,
    data,
    rows: data
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    continued: existsSync(join(dir, 'continued')),
  };
}

function healthy(done) {
  assert.equal(done.status, 0, done.stderr);
  assert.doesNotMatch(done.stderr, /SCRIPT ERROR|Parse Error/);
  return done;
}

const record = (name, main) => healthy(run({ 'lib.gd': probe(LIB, name, 'record'), 'main.gd': main }));
const replay = (source, name, main, input) =>
  run({ 'lib.gd': probe(source, name, 'replay'), 'main.gd': main }, input);
const untimed = (done) => done.rows.map(({ ns, ...row }) => row);

test('discovers typed data-only functions', () => {
  const found = gdscript.discover(LIB, 'lib.gd');
  assert.deepEqual(
    found.map((b) => b.name),
    ['total', 'bump', 'normalize', 'checksum', 'first', 'widen', 'pair', 'fib', 'is_even'],
  );
  assert.deepEqual(found[0], {
    name: 'total',
    line: 5,
    parameters: ['ints', 'int'],
    signature: 'static func total(values:Array[int],scale:int=1)->int',
  });
  assert.deepEqual(
    found.slice(2, 5).map((b) => b.parameters),
    [['strings'], ['ints'], ['json']],
  );
});

test('declines functions that are untyped, stateful or have side effects', () => {
  const source = lines(
    'extends Node',
    'const Helper = preload("res://helper.gd")',
    'const LIMIT := 5',
    'var calls: int = 0',
    'func untyped(a) -> int:\n\treturn 1',
    'func inferred(a := 1) -> int:\n\treturn a',
    'func open_type(a: int):\n\treturn a',
    'func nothing(a: int) -> void:\n\tpass',
    'func floating(a: float) -> int:\n\treturn 1',
    'func member(a: int) -> int:\n\treturn a + calls',
    'func writes(a: int) -> int:\n\tcalls += 1\n\treturn a',
    'func noisy(a: int) -> int:\n\tprint(a)\n\treturn a',
    'func indirect(a: int) -> int:\n\treturn noisy(a)',
    'func chance(a: int) -> int:\n\treturn randi() % a',
    'func engine(a: int) -> int:\n\treturn OS.get_processor_count() + a',
    'func helped(a: int) -> int:\n\treturn Helper.run(a)',
    'func myself(a: int) -> int:\n\treturn self.calls + a',
    'func child(a: int) -> int:\n\treturn $Child.value + a',
    'func waits(a: int) -> int:\n\tawait get_tree().process_frame\n\treturn a',
    'func anonymous(a: Array) -> Array:\n\treturn a.map(func(x): return x)',
    'func shuffled(a: Array) -> Array:\n\ta.shuffle()\n\treturn a',
    'func inherited(a: int) -> int:\n\treturn get_index() + a',
    'func leaked(a: int) -> int:\n\tif a > 0:\n\t\tvar calls := a\n\treturn calls',
    'func _ready() -> int:\n\treturn 1',
    '@rpc\nfunc remote(a: int) -> int:\n\treturn a',
    'class Inner:\n\tfunc nested(a: int) -> int:\n\t\treturn a',
    '@warning_ignore("unused_parameter")',
    'func kept(\n\ta: int, # print(a)\n\tb: String = "print(a) # )",\n) -> int:',
    '# A comment at the margin does not end the body.',
    '\tvar text := """\nprint(a)\n"""',
    '\tmatch a:\n\t\t0: return LIMIT\n\t\tvar other: return other + len(text + b)',
  );
  assert.deepEqual(
    gdscript.discover(source, 'lib.gd').map((b) => b.name),
    ['kept'],
  );
  assert.deepEqual(gdscript.discover(LIB, 'lib.py'), []);
  assert.deepEqual(gdscript.discover('func f(a: int) -> int:\n\treturn "open\n', 'lib.gd'), []);
  assert.deepEqual(gdscript.discover('func f(a: int) -> int:\n\treturn (a\n', 'lib.gd'), []);
});

test('returns the whole source and rejects stale or repeated instrumentation', () => {
  const [target] = gdscript.discover(LIB, 'lib.gd');
  for (const mode of ['record', 'replay']) {
    const probed = probe(LIB, 'total', mode);
    assert.ok(probed.startsWith(`${LIB.slice(0, LIB.indexOf('total('))}__fa_call_total(`));
    assert.ok(probed.includes('scale: int = 1) :'));
    assert.ok(probed.includes(LIB.slice(LIB.indexOf('\tvar sum'))));
    assert.equal(gdscript.instrument(probed, 'lib.gd', target, mode), undefined);
  }
  assert.ok(
    probe(LIB, 'normalize', 'record').includes(
      '__fa_call_normalize(items: Array[String]) -> Array[String]:',
    ),
  );
  assert.equal(gdscript.instrument(`\n${LIB}`, 'lib.gd', target, 'record'), undefined);
  const changed = LIB.replace('scale: int = 1', 'scale: int = 2');
  assert.equal(gdscript.instrument(changed, 'lib.gd', target, 'record'), undefined);
  assert.doesNotMatch(probe(SCENE, 'score', 'replay'), /\t/);
});

runtime('records real calls without changing what the workload prints', () => {
  const main = driver('print(Lib.total([1, 2, 3], 2))', 'print(Lib.total([]))', 'print(Lib.total([500]))');
  const plain = healthy(run({ 'lib.gd': LIB, 'main.gd': main }));
  const done = record('total', main);
  assert.equal(done.stdout, plain.stdout);
  assert.deepEqual(untimed(done), [
    { args: [[1, 2, 3], 2], after: [[1, 2, 3], 2], value: 12 },
    { args: [[], 1], after: [[], 1], value: 0 },
    { args: [[500], 1], after: [[500], 1], value: 100 },
  ]);
  assert.ok(done.rows.every((row) => Number.isInteger(row.ns) && row.ns >= 0));
});

runtime('keeps mutations, Unicode text and typed or packed arrays intact', () => {
  for (const [name, call, args, after, value] of [
    ['bump', 'print(lib.bump([1, 2], 3))', [[1, 2], 3], [[4, 5], 3], 2],
    [
      'normalize',
      'print(lib.normalize([" Zoë 😀 ", "A\\tB\\u0001\\"\\\\"]))',
      [[' Zoë 😀 ', 'A\tB\u0001"\\']],
      [[' Zoë 😀 ', 'A\tB\u0001"\\']],
      ['zoë 😀', 'a\tb\u0001"\\'],
    ],
    ['checksum', 'print(lib.checksum(PackedInt32Array([4, 5])))', [[4, 5]], [[4, 5]], 9],
    ['is_even', 'print(lib.is_even(4))', [4], [4], true],
  ]) {
    const main = driver(call);
    assert.deepEqual(untimed(record(name, main)), [{ args, after, value }], name);
    const done = replay(LIB, name, main, `${JSON.stringify(args)}\n`);
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(done.rows, [{ value, after }], name);
  }
});

runtime('skips unsupported inputs, encodes wide returns and limits records', () => {
  const skipped = record(
    'first',
    driver(
      'print(lib.first([1.5]))',
      'print(lib.first([{"a": 1}]))',
      'print(lib.first([9007199254740993]))',
      'print(lib.first([[7, "x", true, null]]))',
    ),
  );
  assert.deepEqual(
    skipped.rows.map((row) => row.args),
    [[[[7, 'x', true, null]]]],
  );
  assert.equal(record('widen', driver('print(lib.widen(3))')).rows[0].value, '27021597764222973');
  const aliased = record(
    'pair',
    driver('var same: Array[int] = [1]', 'lib.pair(same, same)', 'lib.pair([1], [2, 3])'),
  );
  assert.deepEqual(untimed(aliased), [
    {
      args: [[1], [2, 3]],
      after: [
        [1, 1],
        [2, 3],
      ],
      value: 2,
    },
  ]);
  const many = record('fib', driver('for i in 20:', '\tlib.fib(10)'));
  assert.equal(many.rows.length, 16);
  assert.ok(many.rows.every((row) => row.args[0] === 10 && row.value === 55));
});

runtime('round-trips through the coordinator checks and catches mutants', () => {
  for (const [name, call, good, mutant] of [
    [
      'total',
      'Lib.total([500], 2)',
      [
        'for value in values:\n\t\tsum += value * scale',
        'for i in values.size():\n\t\tsum += values[i] * scale',
      ],
      ['return mini(sum, LIMIT)', 'return sum'],
    ],
    [
      'bump',
      'lib.bump([1, 2], 3)',
      ['for i in values.size():', 'for i in range(values.size()):'],
      ['for i in values.size():', 'for i in values.size() - 1:'],
    ],
    [
      'fib',
      'lib.fib(10)',
      ['var previous := fib(n - 1)\n\treturn previous +', 'return fib(n - 1) +'],
      ['return previous + fib(n - 2)', 'return previous + fib(n - 2) + 1'],
    ],
  ]) {
    const main = driver(call);
    const binding = gdscript.discover(LIB, 'lib.gd').find((b) => b.name === name);
    const rows = records(record(name, main).data, binding);
    const cases = suite(binding, rows);
    const observe = ([from, to], baseline = false) => {
      assert.ok(LIB.includes(from));
      return answers(replay(LIB.replace(from, to), name, main, cases.payload).data, cases, baseline);
    };
    const reference = observe(['', ''], true);
    verifyBaseline(rows, cases, reference);
    compare(reference, observe(good));
    assert.throws(() => compare(reference, observe(mutant)), /mismatch/, name);
  }
});

runtime('replays every case at the first call and then stops', () => {
  const main = driver('print(Lib.total([9]))', 'print("workload continued")');
  const done = replay(LIB, 'total', main, '[[1,2,3],2]\n[[],-0]\n[[60,60],1]\n');
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.rows, [
    { value: 12, after: [[1, 2, 3], 2] },
    { value: 0, after: [[], 0] },
    { value: 100, after: [[60, 60], 1] },
  ]);
  // Only Windows can stop inside the call; elsewhere quit() waits for the stack.
  if (process.platform === 'win32') {
    assert.equal(done.continued, false);
    assert.doesNotMatch(done.stdout, /workload continued/);
  }
});

runtime('fails closed on invalid input and runtime errors', () => {
  const main = driver('print(Lib.total([9]))');
  for (const bad of [
    '',
    '[1]\n',
    '[["a"],1]\n',
    '[[1.5],1]\n',
    '[[1],1,1]\n',
    '[[1],1]\n[OS.crash("x")]\n',
  ]) {
    assert.equal(replay(LIB, 'total', main, bad).data, '', bad);
  }
  const broken = LIB.replace('return mini(sum, LIMIT)', 'return values[99]');
  assert.equal(replay(broken, 'total', main, '[[1],1]\n').data, '');
  // Only a nested call fails here, so the outer result alone would look normal.
  const nested = LIB.replace('\t\treturn n\n', '\t\treturn [0][n]\n');
  assert.equal(replay(nested, 'fib', driver('lib.fib(1)'), '[5]\n').data, '');
});

runtime('probes a function inside a space-indented SceneTree script', () => {
  const at = (mode, input) => healthy(run({ 'main.gd': probe(SCENE, 'score', mode, 'main.gd') }, input));
  assert.deepEqual(untimed(at('record')), [{ args: [[3, 4]], after: [[3, 4]], value: 4 }]);
  assert.deepEqual(at('replay', '[[1,9,2]]\n').rows, [{ value: 9, after: [[1, 9, 2]] }]);
});
