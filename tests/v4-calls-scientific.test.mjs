import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zig } from '../dist/calls/zig.js';
import { fortran } from '../dist/calls/fortran.js';
import { nim } from '../dist/calls/nim.js';
import { pascal } from '../dist/calls/pascal.js';
import { records, suite, answers, verifyBaseline } from '../dist/calls/evidence.js';

const zigSource = String.raw`const std = @import("std");
const count = 2; const run = 1; // fn bump(x: i32) i32 { }
pub fn bump(values: []i32, step: i32) i32 {
  var total:i32 = 0;
  for (values) |*n| {
    n.* += step;
    total += n.*;
  }
  return total;
}
pub fn main(init: std.process.Init) !void {
  var a = [_]i32{ run, count };
  if (bump(&a, 3) != 9) return error.BadOutput;
  try std.Io.File.stdout().writeStreamingAll(init.io, "ok\n");
}`;
const fortranSource = `program demo
  implicit none
  integer :: a(2)=[1,2], step=3
  if (bump(a,step)/=9) error stop 1
  print '(a)', 'ok'
contains
  INTEGER FUNCTION Bump(values, step) result(total)
    integer, intent(inout) :: values(:)
    integer, intent(in) :: step
    values=values+step
    total=sum(values)
  end function bump
end program demo`;

function project(adapter, file, source, compiler, version, args) {
  const cmd = adapter.languages[0];
  const available = spawnSync(compiler, version, { encoding: 'utf8' });
  const supported = available.status === 0 && (adapter !== zig || /^0\.17\./.test(available.stdout));
  test(
    cmd + ' records a mutation and replays typed values in both orders',
    { skip: !supported && 'needs ' + compiler + (adapter === zig ? ' 0.17' : '') },
    (t) => {
      const cwd = mkdtempSync(join(tmpdir(), 'fa-science-'));
      t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
      const input = join(cwd, 'args.jsonl'),
        output = join(cwd, 'out.jsonl');
      const env = { ...process.env, FAST_ANYTHING_INPUT: input, FAST_ANYTHING_OUTPUT: output };
      const options = { cwd, env, encoding: 'utf8', timeout: 120_000 };
      const [target] = adapter.discover(source, file);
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

project(zig, 'main.zig', zigSource, 'zig', ['version'], (exe) => [
  'build-exe',
  'main.zig',
  '-femit-bin=' + exe,
]);
project(fortran, 'main.f90', fortranSource, 'gfortran', ['--version'], (exe) => [
  '-std=f2018',
  '-fcheck=all',
  'main.f90',
  '-o',
  exe,
]);

const nimSource = `proc bump*(values: var seq[int32], step: int32): int32 =
  for item in values.mitems:
    item += step
    result += item
var a = @[1'i32, 2'i32]
doAssert bump(a, 3) == 9
echo "ok"
`;
project(nim, 'main.nim', nimSource, 'nim', ['--version'], (exe) => [
  'c',
  '--parallelBuild:1',
  '--nimcache:cache',
  '--out:' + exe,
  'main.nim',
]);
const pascalSource = `program demo;
{$mode objfpc}{$H+}
var a:array[0..1] of longint;
function Bump(var values:array of longint; step:longint): longint;
var i:longint;
begin
  Result:=0;
  for i:=0 to high(values) do begin
    values[i]:=values[i]+step;
    Result:=Result+values[i]
  end
end;
begin
  a[0]:=1; a[1]:=2;
  if Bump(a,3)<>9 then halt(2);
  writeln('ok')
end.`;
project(pascal, 'main.pas', pascalSource, 'fpc', ['-iV'], (exe) => ['-Cr', '-o' + exe, 'main.pas']);
test('Free Pascal skips custom types, overloads, conditionals and nested routines', () => {
  const find = (s) => pascal.discover(s, 'main.pas');
  assert.deepEqual(find(pascalSource)[0].parameters, ['ints', 'int']);
  for (const src of [
    pascalSource.replace('array of longint', 'array of Custom'),
    pascalSource.replace('var i:longint;', 'function Nested(n:integer):integer; begin result:=n end;'),
    pascalSource.replace('step:longint', 'step:pointer'),
    pascalSource.replace('var i:longint;', 'overload;'),
    pascalSource.replace('{$mode objfpc}', '{$ifdef foo}'),
    pascalSource.replace('program demo', 'program fav4code'),
  ])
    assert.deepEqual(find(src), [], src);
});
test('Nim rejects overloads, pragmas, generics and unresolved aliases', () => {
  const find = (s) => nim.discover(s, 'main.nim');
  assert.deepEqual(find(nimSource)[0].parameters, ['ints', 'int']);
  for (const src of [
    nimSource.replace('seq[int32]', 'seq[Custom]'),
    nimSource.replace('bump*', 'bump*[T]'),
    nimSource.replace('int32 =', 'int32 {.inline.} ='),
    nimSource + 'proc b_ump(x:int32):int32 = x',
    nimSource + 'let s = """proc bump()"""',
    nimSource + 'let fa_v4 = 1',
  ])
    assert.deepEqual(find(src), [], src);
});

test('Zig requires a local entry context and one concrete file-level target', () => {
  const find = (s) => zig.discover(s, 'main.zig');
  const [target] = find(zigSource);
  assert.deepEqual(target.parameters, ['ints', 'int']);
  assert.equal(target.line, 3);
  assert.deepEqual(find(zigSource.replace('[]i32', '[2]u16'))[0].parameterLengths, [2, null]);
  for (const src of [
    zigSource.replace('pub fn main', 'pub fn other'),
    zigSource.replace('[]i32', 'anytype'),
    zigSource.replace('[]i32', '*i32'),
    zigSource.replace('step: i32', 'step: []const i32'),
    zigSource.replace(') i32 {\n  var', ') !i32 {\n  var'),
    zigSource + '\nfn bump(n: i64) i64 { return n; }',
    zigSource + '\nconst X = struct { fn bump(x:i32) void {} };',
    zigSource + '\nconst faV4Probe = 1;',
  ])
    assert.deepEqual(find(src), [], src);
  assert.equal(zig.instrument(zigSource, 'main.zig', { ...target, line: 4 }, 'record'), undefined);
});

test('Fortran matches case-insensitively and rejects incomplete or ambiguous interfaces', () => {
  const find = (s) => fortran.discover(s, 'main.f90');
  const [target] = find(fortranSource);
  assert.equal(target.name, 'bump');
  assert.equal(target.line, 7);
  assert.deepEqual(target.parameters, ['ints', 'int']);
  assert.deepEqual(find(fortranSource.replace('values(:)', 'values(5)'))[0].parameterLengths, [5, null]);
  for (const src of [
    fortranSource.replace('inout', 'out'),
    fortranSource.replace('values(:)', 'values(:,:)'),
    fortranSource.replace('integer, intent(inout)', 'real, intent(inout)'),
    fortranSource.replace('INTEGER FUNCTION', 'pure integer function'),
    fortranSource.replace('end function bump', 'end function other'),
    fortranSource + '\ninteger function BUMP(n)\ninteger :: n\nend function',
    fortranSource.replace('program demo', '#ifdef test\nprogram demo'),
  ])
    assert.deepEqual(find(src), [], src);
  assert.equal(
    fortran.instrument(fortranSource, 'main.f90', { ...target, name: 'other' }, 'record'),
    undefined,
  );
});
