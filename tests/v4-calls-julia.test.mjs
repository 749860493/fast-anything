import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { julia } from '../dist/calls/julia.js';
import { answers, compare, records, suite, verifyBaseline } from '../dist/calls/evidence.js';

const LIB = `#!/usr/bin/env julia
#= outer #= nested =# function hidden(x) end =#
const MOD = 1_000_000_007

"""Counts pairs within a limit and sorts \`v\` in place."""
function count_pairs!(v::Vector{Int}, limit::Int)::Int
    total = 0
    for i in 1:length(v), j in i+1:length(v)
        if v[i] + v[j] <= limit
            total += 1
        end
    end
    sort!(v)
    return total
end

clamp_mod(x::Integer) = mod(x, MOD)

@inline scale(x::Float64, n) = x * n

shout(s::String) =
    uppercase(s) *
    "!"

function total(v)
    total = zero(eltype(v))
    for x in v[begin:end]
        total += clamp_mod(x)
    end
    total
end

fib(n::Int) = n < 2 ? n : fib(n - 1) + fib(n - 2)

function evens(v::AbstractVector{<:Integer})
    out = [x for x in v if iseven(x)]
    sort!(out; rev = true, by = abs)
    row = out'
    tags = (:end, :for, 'e', '\\'')
    return out[1:min(end, 3)]
end

function bump!(v)
    for i in eachindex(v)
        v[i] += 1
    end
    v
end

greet(name::String, flag::Bool) = flag ? "hi $name" : name
`;

const root = mkdtempSync(join(tmpdir(), 'fa-calls-julia-'));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

const installed = spawnSync('julia', ['--version']).status === 0;
const runtime = (title, fn) => test(title, { skip: !installed && 'requires julia' }, fn);

function binding(source, name) {
  const found = julia.discover(source, 'lib.jl').find((b) => b.name === name);
  assert.ok(found, `${name} should be discovered`);
  return found;
}

function probe(source, name, mode) {
  const probed = julia.instrument(source, 'lib.jl', binding(source, name), mode);
  assert.ok(probed);
  return probed;
}

function run(source, app, input) {
  const dir = mkdtempSync(join(root, 'case-'));
  const output = join(dir, 'out.jsonl');
  const inputFile = join(dir, 'in.jsonl');
  writeFileSync(join(dir, 'lib.jl'), source);
  writeFileSync(join(dir, 'app.jl'), `include("lib.jl")\n${app}\n`);
  if (input !== undefined) writeFileSync(inputFile, input);
  const done = spawnSync('julia', ['--startup-file=no', 'app.jl'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 180000,
    env: { ...process.env, FAST_ANYTHING_OUTPUT: output, FAST_ANYTHING_INPUT: inputFile },
  });
  return {
    status: done.status,
    stdout: done.stdout?.replace(/\r/g, ''),
    stderr: done.stderr,
    data: existsSync(output) ? readFileSync(output, 'utf8') : '',
  };
}

// Record the workload, then replay the generated suite on the same source.
function roundTrip(name, app) {
  const recorded = run(probe(LIB, name, 'record'), app);
  assert.equal(recorded.status, 0, recorded.stderr);
  const target = binding(LIB, name);
  const rows = records(recorded.data, target);
  const cases = suite(target, rows);
  const replayed = run(probe(LIB, name, 'replay'), app, cases.payload);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.equal(replayed.stdout, '', 'the workload must not continue after replay');
  const reference = answers(replayed.data, cases, true);
  verifyBaseline(rows, cases, reference);
  return { recorded, rows, cases, reference };
}

test('offers typed, untyped, long and short definitions', () => {
  assert.deepEqual(
    julia.discover(LIB, 'lib.jl').map((b) => [b.name, b.parameters]),
    [
      ['count_pairs!', ['ints', 'int']],
      ['clamp_mod', ['int']],
      ['scale', ['float', 'json']],
      ['shout', ['string']],
      ['total', ['json']],
      ['fib', ['int']],
      ['evens', ['ints']],
      ['bump!', ['json']],
      ['greet', ['string', 'bool']],
    ],
  );
  const found = binding(LIB, 'count_pairs!');
  assert.equal(found.signature, 'count_pairs!(v::Vector{Int},limit::Int)::Int');
  assert.equal(
    found.line,
    LIB.split('\n').findIndex((line) => line.startsWith('function count_pairs!')) + 1,
  );
});

test('rejects effects, outer state and unsupported shapes', () => {
  const source = [
    'noisy(x) = (println(x); x)',
    'function calls_noisy(x)\n    noisy(x)\nend',
    'counter = Ref(0)',
    'bump(x) = counter[] += x',
    'const TABLE = [1, 2, 3]',
    'lookup(i::Int) = TABLE[i]',
    'elsewhere(i::Int) = OTHER_FILE_TABLE[i]',
    'OFFSET = 3',
    'shifted(v) = map(x -> x + OFFSET, v)',
    'defaults(x, y = 2) = x + y',
    'keywords(x; y) = x + y',
    'splat(x...) = length(x)',
    'generic(x::T) where {T} = x',
    'table(d::Dict) = length(d)',
    'main() = 1',
    'twice(x) = x',
    'twice(x::Int) = x + 1',
    'module Inner\ninside(x) = x\nend',
    '@generated function made(x)\n    x\nend',
    'Base.length(x::Int) = x',
    'function writes(x)\n    global seen = x\n    x\nend',
    'interpolated(x) = "v=$(x)"',
    'outer_name(x) = "v=$counter $x"',
    'shelled(x) = `echo`',
    'clock(x) = x + time()',
    'random(x) = x + rand()',
    'evaluated(s::String) = eval(Meta.parse(s))',
    'environment(k::String) = ENV[k]',
    'logged(x) = (@info "x" x; x)',
    'sliced(v) = v[begin:LIMIT]',
    // The one acceptable definition proves that the file itself was parsed.
    'fine(x) = x + 1',
  ].join('\n');
  assert.deepEqual(
    julia.discover(source, 'lib.jl').map((b) => b.name),
    ['fine'],
  );
});

test('fails closed on text it cannot follow', () => {
  assert.deepEqual(julia.discover(LIB, 'lib.py'), []);
  assert.deepEqual(julia.discover('f(x) = "open', 'lib.jl'), []);
  assert.deepEqual(julia.discover('function f(x)\n    x\n', 'lib.jl'), []);
  assert.deepEqual(julia.discover('f(x) = x\nend\n', 'lib.jl'), []);
  assert.deepEqual(julia.discover('f(x) = (x]\n', 'lib.jl'), []);
  assert.deepEqual(julia.discover('f(x) = "$(join(x, ","))"\ng(x) = x\n', 'lib.jl'), []);
});

test('returns the whole source and rejects stale or repeated instrumentation', () => {
  for (const mode of ['record', 'replay']) {
    const long = probe(LIB, 'count_pairs!', mode);
    assert.ok(long.startsWith('#!/usr/bin/env julia\n# Fast Anything probe'));
    assert.ok(long.includes(`const MODE = "${mode}"`));
    assert.ok(long.includes('limit::Int)::Int\nlet __fa = __FaProbe.probe('));
    assert.ok(long.includes('Core.tuple(v, limit))'));
    assert.ok(long.endsWith(LIB.slice(LIB.indexOf('    total = 0'))));
    assert.equal(julia.instrument(long, 'lib.jl', binding(LIB, 'count_pairs!'), mode), undefined);

    const short = probe(LIB, 'shout', mode);
    assert.ok(short.includes('shout(s::String) = begin\nlet __fa = '));
    assert.ok(short.includes('    uppercase(s) *\n    "!"\nend\n\nfunction total(v)'));
  }
  const target = binding(LIB, 'fib');
  assert.equal(
    julia.instrument(LIB.replace('fib(n::Int)', 'fib(n)'), 'lib.jl', target, 'record'),
    undefined,
  );
  assert.equal(julia.instrument(`\n${LIB}`, 'lib.jl', target, 'record'), undefined);
});

runtime('records and replays argument mutation, and detects a wrong candidate', () => {
  const app = 'v = [3, 1, 2]\nprintln(count_pairs!(v, 4))\nprintln(v)';
  const { recorded, rows, cases, reference } = roundTrip('count_pairs!', app);
  assert.equal(recorded.stdout, '2\n[1, 2, 3]\n');
  assert.deepEqual(
    rows.map(({ args, value, after }) => ({ args, value, after })),
    [{ args: [[3, 1, 2], 4], value: 2, after: [[1, 2, 3], 4] }],
  );
  const candidate = LIB.replace('    sort!(v)\n', '');
  const wrong = run(probe(candidate, 'count_pairs!', 'replay'), app, cases.payload);
  assert.equal(wrong.status, 0, wrong.stderr);
  assert.throws(() => compare(reference, answers(wrong.data, cases, false)), /argument mutation/);
});

runtime('keeps Float64 apart from Int after a JSON round trip', () => {
  const { rows } = roundTrip('scale', 'println(scale(2.0, 3))');
  assert.deepEqual(rows[0].value, { 'jl:f64': 6 });
});

runtime('round-trips unicode and escaped strings through a short definition', () => {
  const { rows } = roundTrip('shout', 'shout("héllo \\"wörld\\"\\t\\\\ 😀")');
  assert.equal(rows[0].args[0], 'héllo "wörld"\t\\ 😀');
  assert.equal(rows[0].value, 'HÉLLO "WÖRLD"\t\\ 😀!');
});

runtime('records at most 16 outer calls of a recursive function', () => {
  const { recorded, rows } = roundTrip('fib', 'for n in 1:20\n    fib(n)\nend\nprintln(fib(10))');
  assert.equal(recorded.stdout, '55\n');
  assert.deepEqual(
    rows.map((row) => row.args[0]),
    Array.from({ length: 16 }, (_, i) => i + 1),
  );
});

runtime('skips unsupported runtime types and marks a returned argument', () => {
  const app = 'bump!(Int32[1])\nprintln(bump!([1, 2]))\nprintln(bump!([1.5]))';
  const { recorded, rows } = roundTrip('bump!', app);
  assert.equal(recorded.stdout, '[2, 3]\n[2.5]\n');
  assert.deepEqual(
    rows.map((row) => [row.args, row.value, row.after]),
    [[[[1, 2]], { 'jl:arg': 1 }, [[2, 3]]]],
  );
});

runtime('never evaluates replay data and fails closed', () => {
  for (const input of ['[exit(0)]\n', '[[1],2]\n', '["text"]\n', '[[1]] trailing\n']) {
    const done = run(probe(LIB, 'bump!', 'replay'), 'bump!([1])', input);
    assert.equal(done.status, 86, input);
    assert.equal(done.data, '');
    assert.equal(done.stdout, '');
  }
});
