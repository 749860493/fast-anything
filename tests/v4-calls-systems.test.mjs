import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { d } from '../dist/calls/d.js';
import { v } from '../dist/calls/v.js';
import { odin } from '../dist/calls/odin.js';
import { records, suite, answers, verifyBaseline } from '../dist/calls/evidence.js';

function project(adapter, file, source, compiler, version, args) {
  const cmd = adapter.languages[0];
  const available = spawnSync(compiler, version, { encoding: 'utf8' });
  test(
    cmd + ' records a mutation and replays typed values in both orders',
    { skip: available.status !== 0 && 'needs ' + compiler },
    (t) => {
      const cwd = mkdtempSync(join(tmpdir(), 'fa-systems-'));
      t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
      const input = join(cwd, 'args.jsonl'),
        output = join(cwd, 'out.jsonl');
      const env = { ...process.env, FAST_ANYTHING_INPUT: input, FAST_ANYTHING_OUTPUT: output };
      const options = { cwd, env, encoding: 'utf8', timeout: 120_000 };
      const [target] = adapter.discover(source, file);
      assert.deepEqual(target.parameters, ['ints', 'int']);
      function compile(mode) {
        const exe = join(cwd, mode + (process.platform === 'win32' ? '.exe' : ''));
        writeFileSync(join(cwd, file), adapter.instrument(source, file, target, mode));
        const build = spawnSync(compiler, args(exe), options);
        assert.ifError(build.error);
        assert.equal(build.status, 0, build.stderr || build.stdout);
        return (payload = '', invalid = false) => {
          rmSync(output, { force: true });
          writeFileSync(input, payload);
          const run = spawnSync(exe, [], { ...options, timeout: 10_000 });
          assert.ifError(run.error);
          assert.equal(run.status, invalid ? 1 : 0, run.stderr);
          assert.equal(run.stdout.trim(), mode === 'record' ? 'ok' : '');
          assert.equal(run.stderr, '');
          if (invalid) {
            assert.equal(existsSync(output), false);
            return;
          }
          return readFileSync(output, 'utf8');
        };
      }
      const rows = records(compile('record')(), target);
      assert.deepEqual(
        rows.map(({ args, value, after }) => ({ args, value, after })),
        [{ args: [[1, 2], 3], value: 9, after: [[4, 5], 3] }],
      );
      const cases = suite(target, rows);
      const replay = compile('replay');
      const reference = answers(replay(cases.payload), cases, true);
      verifyBaseline(rows, cases, reference);
      assert.deepEqual(
        replay('[[-5,9],-3]\n[[],8]\n')
          .trim()
          .split('\n')
          .map((s) => JSON.parse(s)),
        [
          { value: -2, after: [[-8, 6], -3] },
          { value: 0, after: [[], 8] },
        ],
      );
      for (const bad of [
        '[]',
        '[[0],null]',
        '[[1.5],0]',
        '[[2147483648],0]',
        '[[1],1]ignored',
        '[[1,],-1]',
      ])
        replay(bad + '\n', true);
    },
  );
}

const dSource = `import std.stdio;
int bump(int[] xs, int step) {
  int total=0;
  foreach(ref n;xs) { n+=step; total+=n; }
  return total;
}
void main() {
  int[] a=[1,2];
  assert(bump(a,3)==9);
  writeln("ok");
}`;
project(d, 'main.d', dSource, 'ldc2', ['--version'], (exe) => ['main.d', '-of=' + exe]);

const vSource = `module main
fn bump(mut xs []int, step int) int {
  mut total := 0
  for i in 0 .. xs.len {
    xs[i] += step
    total += xs[i]
  }
  return total
}
fn main() {
  mut a := [1,2]
  assert bump(mut a,3)==9
  println('ok')
}`;
project(v, 'main.v', vSource, 'v', ['version'], (exe) => ['-o', exe, 'main.v']);

const odinSource = `package main
import "core:fmt"
bump :: proc(xs: []i32, step: i32) -> i32 {
  total:i32
  for &n in xs {
    n+=step
    total+=n
  }
  return total
}
main :: proc() {
  a := [2]i32{1,2}
  assert(bump(a[:],3)==9)
  fmt.println("ok")
}`;
project(odin, 'main.odin', odinSource, 'odin', ['version'], (exe) => [
  'build',
  'main.odin',
  '-file',
  '-thread-count:1',
  '-out:' + exe,
]);

test('typed system probes reject stale, nested, ambiguous and unsupported declarations', () => {
  for (const [adapter, file, source, typ] of [
    [d, 'main.d', dSource, 'int[]'],
    [odin, 'main.odin', odinSource, '[]i32'],
    [v, 'main.v', vSource, '[]int'],
  ]) {
    const find = (s) => adapter.discover(s, file);
    const [target] = find(source);
    assert.ok(target);
    const header = source.split('\n').find((line) => line.includes('bump'));
    assert.deepEqual(
      find('/* ' + header + ' */\n' + source).map((t) => t.name),
      ['bump'],
    );
    assert.equal(adapter.instrument(source, file, { ...target, line: 100 }, 'record'), undefined);
    for (const text of [
      source.replace(typ, 'Custom'),
      source + '\n' + header + ' }\n',
      source.replace(header, '// ' + header),
      source.replace(header, '/* ' + header + ' */'),
      source + '\n/* unfinished',
      source + '\n// fav4busy',
      source.replace('xs', 'bump'),
    ])
      assert.deepEqual(find(text), [], text);
  }
});
