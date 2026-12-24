import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crystal } from '../dist/calls/crystal.js';

const LIB = String.raw`#!/usr/bin/env crystal
# def ghost(n : Int32) : Int32
def count_pairs(values : Array(Int32), limit : Int32) : Int32
  total = 0
  values.sort!
  values.each_with_index do |a, i|
    values.each_with_index do |b, j|
      total += 1 if i < j && a + b <= limit
    end
  end
  total
end

def fib(n : Int32) : Int64
  n < 2 ? n.to_i64 : fib(n - 1) + fib(n - 2)
end

def label(
  name : String,
  loud : Bool = false
) : String
  text = "#{name}/#{name.size}"
  loud ? text.upcase : text
end

def bump!(values : Array(Int64)) : Array(Int64)
  values.map! { |v| v + 1 }
end

def clear(values : Array(UInt32)) : Nil
  values.clear
end

def first_even(values : Array(Int32)) : Int32?
  values.find(&.even?)
end

def widen(n : Int64) : Int64
  n * 4
end

private def tricky(p : String) : Int32
  parts = p.split(/"|#\/ /)
  words = %w(end def puts)
  quote = '\''
  doc = <<-TEXT
end
puts
TEXT
  begin
    parts.size // 2 + words.size + doc.size + (quote == '"' ? 1 : 0)
  rescue
    0
  end
end
`;

const APP = String.raw`data = [3, 1, 2]
puts count_pairs(data, 4)
puts data
puts fib(10)
puts label("a\"é")
puts bump!([1_i64, 2_i64]).sum
clear([1_u32])
puts first_even([1, 3]).inspect
puts widen(9007199254740992_i64)
puts widen(9007199254740991_i64)`;
const BASELINE = '2\n[1, 2, 3]\n55\na"é/3\n5\nnil\n36028797018963968\n36028797018963964\n';

const root = mkdtempSync(join(tmpdir(), 'fa-calls-crystal-'));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

const installed = spawnSync('crystal', ['--version']).status === 0;
const runtime = (title, fn) => test(title, { skip: !installed && 'requires crystal' }, fn);

const binding = (name, source = LIB) => {
  const found = crystal.discover(source, 'lib.cr').find((b) => b.name === name);
  assert.ok(found, `${name} should be discovered`);
  return found;
};
const probe = (name, mode, source = LIB) => {
  const probed = crystal.instrument(source, 'lib.cr', binding(name, source), mode);
  assert.ok(probed);
  return probed;
};

function run(source, app, input) {
  const dir = mkdtempSync(join(root, 'case-'));
  const output = join(dir, 'out.jsonl');
  const inputFile = join(dir, 'in.jsonl');
  writeFileSync(join(dir, 'lib.cr'), source);
  writeFileSync(join(dir, 'app.cr'), `require "./lib"\n${app}\n`);
  if (input !== undefined) writeFileSync(inputFile, input);
  const done = spawnSync('crystal', ['run', 'app.cr'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 300000,
    env: {
      ...process.env,
      CRYSTAL_CACHE_DIR: join(root, 'cache'),
      FAST_ANYTHING_OUTPUT: output,
      FAST_ANYTHING_INPUT: inputFile,
    },
  });
  const written = existsSync(output) ? readFileSync(output, 'utf8').trim() : '';
  return {
    status: done.status,
    stdout: (done.stdout ?? '').replaceAll('\r\n', '\n'),
    stderr: done.stderr,
    rows: written ? written.split('\n').map((line) => JSON.parse(line)) : [],
  };
}

test('discovers typed top-level defs with stable bindings', () => {
  const found = crystal.discover(LIB, 'lib.cr');
  assert.deepEqual(
    found.map((b) => [b.name, b.parameters]),
    [
      ['count_pairs', ['ints', 'int']],
      ['fib', ['int']],
      ['label', ['string', 'bool']],
      ['bump!', ['ints']],
      ['clear', ['uints']],
      ['first_even', ['ints']],
      ['widen', ['int']],
      ['tricky', ['string']],
    ],
  );
  assert.equal(found[0].line, 3);
  assert.equal(found[0].signature, 'count_pairs(values:Array(Int32),limit:Int32):Int32');
  assert.equal(found[2].signature, 'label(name:String,loud:Bool=false):String');
  assert.deepEqual(crystal.discover(LIB.replaceAll('\n', '\r\n'), 'lib.cr'), found);
  assert.deepEqual(crystal.discover(LIB, 'lib.rb'), []);
});

test('refuses unsupported, ambiguous and effectful definitions', () => {
  const f = (body, params = 'a : Int32', result = 'Int32') =>
    `def f(${params}) : ${result}\n  ${body}\nend\n`;
  const rejected = {
    overload: f('a') + f('1', 'a : String'),
    untyped: f('1', 'a'),
    noResult: 'def f(a : Int32)\n  a\nend\n',
    float: f('a', 'a : Float64', 'Float64'),
    hash: f('1', 'a : Hash(String, Int32)'),
    splat: f('1', '*a : Int32'),
    external: f('a', 'to a : Int32'),
    block: f('yield a', 'a : Int32, &'),
    generic: f('a', 'a : T', 'T forall T'),
    output: f('puts a\n  a'),
    clock: f('a + Time.utc.second'),
    random: f('a.sample', 'a : Array(Int32)'),
    command: f('`id`', 'a : Int32', 'String'),
    interpolated: f('"#{File.read(a)}"', 'a : String', 'String'),
    transitive: 'def log(a : Int32) : Nil\n  a\nrescue\n  puts a\nend\n' + f('log(a)\n  a'),
    rescued: 'def f(a : Int32) : Int32\n  a\nrescue\n  0\nend\n',
    indentedEnsure: f('a\n  ensure\n  a'),
    moduleMethod: 'module M\n  def f(a : Int32) : Int32\n    a\n  end\nend\n',
    unindented: `module M\n${f('a')}end\n`,
    classMethod: 'class C\n  def self.f(a : Int32) : Int32\n    a\n  end\nend\n',
    conditional: `{% if flag?(:win32) %}\n${f('a')}{% end %}\n`,
    inString: `x = "\n${f('a')}"\n`,
    inHeredoc: `x = <<-DOC\n${f('a')}DOC\n`,
    unterminated: f('"'),
    reserved: f('fa_probe_0', 'fa_probe_0 : Int32'),
  };
  for (const [reason, source] of Object.entries(rejected)) {
    assert.deepEqual(
      crystal.discover(source, 'a.cr').filter((b) => b.name === 'f'),
      [],
      reason,
    );
  }
});

test('injects the probe into the whole source and rejects stale bindings', () => {
  for (const mode of ['record', 'replay']) {
    const probed = probe('count_pairs', mode);
    assert.ok(probed.startsWith('#!/usr/bin/env crystal\nrequire "json"\n'));
    const lines = probed.split('\n');
    let at = 0;
    for (const line of LIB.split('\n')) {
      at = lines.indexOf(line, at) + 1;
      assert.ok(at > 0, `lost line: ${line}`);
    }
  }
  const target = binding('count_pairs');
  for (const stale of [{ signature: 'x' }, { line: 4 }, { name: 'fib' }]) {
    assert.equal(crystal.instrument(LIB, 'lib.cr', { ...target, ...stale }, 'record'), undefined);
  }
  const pair = 'def f(a : Array(Int32), b : Array(Int32)) : Int32\n  a.size + b.size\nend\n';
  assert.match(probe('f', 'record', pair), /ready\? && !a\.same\?\(b\)/);
});

runtime('records real calls before mutation and keeps the workload running', () => {
  const max = 9007199254740991;
  const cases = [
    ['count_pairs', { args: [[3, 1, 2], 4], value: 2, after: [[1, 2, 3], 4] }],
    ['fib', { args: [10], value: 55, after: [10] }],
    ['label', { args: ['a"é', false], value: 'a"é/3', after: ['a"é', false] }],
    ['bump!', { args: [[1, 2]], value: { 'crystal:arg': 0 }, after: [[2, 3]] }],
    ['clear', { args: [[1]], value: null, after: [[]] }],
    ['first_even', { args: [[1, 3]], value: null, after: [[1, 3]] }],
    // The first call is beyond the exact range and is skipped.
    ['widen', { args: [max], value: '36028797018963964', after: [max] }],
  ];
  for (const [name, expected] of cases) {
    const done = run(probe(name, 'record'), APP);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout, BASELINE, name);
    assert.equal(done.rows.length, 1, name);
    const { ns, ...row } = done.rows[0];
    assert.ok(Number.isInteger(ns) && ns >= 0);
    assert.deepEqual(row, expected, name);
  }
  assert.equal(run(probe('fib', 'record'), '20.times { |i| fib(i) }').rows.length, 16);
});

runtime('replays typed cases and stops before the workload continues', () => {
  const sorted = run(probe('count_pairs', 'replay'), APP, '[[5,4,1],6]\n[[],0]\n');
  assert.equal(sorted.status, 0, sorted.stderr);
  assert.equal(sorted.stdout, '');
  assert.deepEqual(sorted.rows, [
    { value: 2, after: [[1, 4, 5], 6] },
    { value: 0, after: [[], 0] },
  ]);

  const flags = run(probe('label', 'replay'), 'puts label("y")\nputs 1', '["x",false]\n["x",true]\n');
  assert.equal(flags.status, 0, flags.stderr);
  assert.equal(flags.stdout, '');
  assert.deepEqual(
    flags.rows.map((row) => row.value),
    ['x/1', 'X/1'],
  );
});

runtime('fails closed on cases that do not fit the declared types', () => {
  const probed = probe('count_pairs', 'replay');
  for (const input of ['[[1],2147483648]\n', '[[1.5],1]\n', '[[1]]\n']) {
    const done = run(probed, APP, input);
    assert.equal(done.status, 86, `${input}${done.stderr}`);
    assert.equal(done.stdout, '');
  }
});
