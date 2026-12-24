import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { haxe } from '../dist/calls/haxe.js';
import { gleam } from '../dist/calls/gleam.js';

const hx = `class Main {
  public static function edit(ids:Array<Int>, n:Int, b:Bool, tags:Array<String>, label:String):Array<Int> {
    if(n == -99) throw "failed";
    if(n == 2) return edit(ids,1,b,tags,label);
    if(ids.length>0) ids[0] += n;
    if(b) tags[0] = label;
    return ids;
  }
  static function main() {
    try edit([], -99, false, [], "") catch(e:Dynamic) {}
    for(i in 0...20) {
      var ids = [-3,1];
      var tags = ["old"];
      var result = edit(ids,2,true,tags,"λ🙂");
      if(ids[0]!=-2 || result!=ids || tags[0]!="λ🙂") throw "mismatch";
    }
    Sys.println("done");
  }
}`;
const gl = `pub fn edit(ids: List(Int), n: Int, b: Bool) -> List(Int) {
  case n, b {
    2, _ -> edit(ids, 1, b)
    1, _ -> [9223372036854775807]
    _, True -> [n, ..ids]
    _, False -> []
  }
}

pub fn main() {
  let _ = edit([], 9007199254740992, False)
${'  let assert [9223372036854775807] = edit([-3, 1], 2, True)\n'.repeat(20)}
  Nil
}`;

test('Haxe and Gleam select only unique typed public definitions', () => {
  for (const [adapter, file, sources] of [
    [
      haxe,
      'Main.hx',
      [
        'class Main { static function f(x:Int):Int{return x;} }',
        'class Main { public function f(x:Int):Int{return x;} }',
        'class Main { public static function f(x:Dynamic):Int{return 0;} }',
        'class Main { public static function f(f:Int):Int{return f;} }',
        'class Main { public static function f(x:Int=1):Int{return x;} }',
        'class Main { public static function f(x:Int):Int{return x;} static function f() {} }',
        '#if debug\n' + hx + '\n#end',
        'class Main { static var s="public static function f(x:Int):Int {return 1;}"; }',
      ],
    ],
    [
      gleam,
      'sample.gleam',
      [
        'fn f(x:Int) -> Int {x}',
        'pub fn f(x) {x}',
        'pub fn f(x: String) -> String {x}',
        'pub fn f(f: Int) -> Int {f}',
        'pub fn f(x: Int) -> Int {x}\nfn f() {1}',
        'pub fn f(x: List(String)) -> Int {0}',
        '@target(javascript)\npub fn f(x: Int) -> Int {x}',
        '// pub fn f(x: Int) -> Int {x}',
        'pub fn f(x: Int) -> Int {x',
      ],
    ],
  ])
    for (const source of sources) assert.deepEqual(adapter.discover(source, file), [], source);
});

for (const [adapter, file, text] of [
  [haxe, 'Main.hx', hx],
  [gleam, 'src/sample.gleam', gl],
]) {
  test(file + ' records recursion and checks exact integer limits and typed arguments', (t) => {
    const f = adapter === gleam;
    const [binding, ...rest] = adapter.discover(text, file);
    assert.deepEqual(rest, []);
    assert.equal(binding.name, 'edit');
    assert.deepEqual(
      binding.parameters,
      f ? ['ints', 'int', 'bool'] : ['ints', 'int', 'bool', 'strings', 'string'],
    );
    assert.equal(adapter.instrument(text, file, { ...binding, signature: 'other' }, 'record'), undefined);
    const target = fileURLToPath(new URL('../target', import.meta.url));
    mkdirSync(target, { recursive: true });
    const cwd = mkdtempSync(join(target, 'typed-calls-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
    const input = join(cwd, 'in.jsonl'),
      output = join(cwd, 'out.jsonl');
    const env = {
      ...process.env,
      FAST_ANYTHING_INPUT: input,
      FAST_ANYTHING_OUTPUT: output,
      ERL_CRASH_DUMP: join(cwd, 'erl_crash.dump'),
      ERL_FLAGS: '+S 2:2 +A 1',
    };
    const home = process.env.FAST_ANYTHING_FUNCTIONAL_HOME;
    const exe = process.platform === 'win32' ? '.exe' : '';
    const gleamBin = home ? join(home, 'gleam', 'gleam' + exe) : 'gleam';
    const erlDir = home ? join(home, 'otp_win64_28.3', 'bin') : '';
    const erl = join(erlDir, 'erl' + exe);
    if (home) {
      const path = Object.keys(env).find((k) => k.toLowerCase() === 'path');
      env[path] = erlDir + delimiter + env[path];
      env.HAXEPATH = join(home, 'haxe', 'haxe_20250509143529_e0b355c');
    }
    const haxeBin = home ? join(env.HAXEPATH, 'haxe' + exe) : 'haxe';
    const run = (cmd, args) => spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 90000 });
    if (run(f ? gleamBin : haxeBin, ['--version']).status !== 0) return t.skip('Compiler unavailable');
    if (f) {
      if (run(erl, ['-noshell', '-s', 'init', 'stop']).status !== 0)
        return t.skip('Erlang runtime unavailable');
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'gleam.toml'), 'name = "sample"\nversion = "1.0.0"\n');
    }
    function build(mode) {
      const instrumented = adapter.instrument(text, file, binding, mode);
      assert.equal(adapter.instrument(instrumented, file, binding, mode), undefined);
      writeFileSync(join(cwd, file), instrumented);
      if (f) {
        const result = run(gleamBin, ['build', '--target', 'erlang', '--warnings-as-errors']);
        assert.equal(result.status, 0, result.stdout + result.stderr);
      }
    }
    function execute(status, stdout = '') {
      writeFileSync(output, '');
      const result = f
        ? run(erl, [
            '-noshell',
            '-pa',
            'build/dev/erlang/sample/ebin',
            '-s',
            'sample',
            'main',
            '-s',
            'init',
            'stop',
          ])
        : run(haxeBin, ['--main', 'Main', '--interp']);
      assert.equal(result.status, status, result.stdout + result.stderr);
      assert.equal(result.stdout.trim(), stdout);
      assert.equal(result.stderr, '');
      return readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s));
    }
    build('record');
    const args = f ? [[-3, 1], 2, true] : [[-3, 1], 2, true, ['old'], 'λ🙂'];
    const expected = f
      ? { value: ['9223372036854775807'], after: args }
      : { value: [-2, 1], after: [[-2, 1], 2, true, ['λ🙂'], 'λ🙂'] };
    const rows = execute(0, f ? '' : 'done');
    assert.equal(rows.length, 16);
    for (const { ns, ...row } of rows) {
      assert.ok(Number.isSafeInteger(ns) && ns >= 0);
      assert.deepEqual(row, { args, ...expected });
    }
    build('replay');
    const empty = f ? [[], 0, false] : [[], 0, false, [], ''];
    const payload = 'a "quote" \\ tab\t line\n Ω🙂\0';
    const negative = f ? [[5], -2, true] : [[5], -2, true, ['old'], payload];
    writeFileSync(input, [args, empty, negative].map((x) => JSON.stringify(x)).join('\n') + '\n');
    assert.deepEqual(execute(0), [
      expected,
      { value: [], after: empty },
      f ? { value: [-2, 5], after: negative } : { value: [3], after: [[3], -2, true, [payload], payload] },
    ]);
    for (const bad of [
      '[1]',
      JSON.stringify(empty.with(1, f ? Number.MAX_SAFE_INTEGER + 1 : 2147483648)),
      JSON.stringify(empty.with(0, [null])),
      JSON.stringify(empty.with(2, 1)),
      JSON.stringify(empty) + ';exit(0)',
    ]) {
      writeFileSync(input, bad + '\n');
      assert.deepEqual(execute(2), []);
    }
  });
}
