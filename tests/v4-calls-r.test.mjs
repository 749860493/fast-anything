import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { r } from '../dist/calls/r.js';

const example = (name) => readFileSync(new URL(`../examples/r/${name}`, import.meta.url), 'utf8');
const fuzzy = example('fuzzy.R');
const rscript = ['Rscript', process.env.R_HOME && join(process.env.R_HOME, 'bin', 'Rscript')]
  .filter(Boolean)
  .find((exe) => spawnSync(exe, ['--version']).status === 0);
const runtime = (title, fn) => test(title, { skip: !rscript && 'requires Rscript' }, fn);

const root = mkdtempSync(join(tmpdir(), 'fa-calls-r-'));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

function probe(source, name, mode, file = 'lib.R') {
  const target = r.discover(source, file).find((binding) => binding.name === name);
  assert.ok(target, `${name} should be discovered`);
  const probed = r.instrument(source, file, target, mode);
  assert.ok(probed);
  return probed;
}

function exec(files, input) {
  const dir = mkdtempSync(join(root, 'case-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const output = join(dir, 'out.jsonl');
  const inputFile = join(dir, 'in.jsonl');
  if (input !== undefined) writeFileSync(inputFile, input);
  const done = spawnSync(rscript, ['--vanilla', 'app.R'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 180000,
    env: { ...process.env, FAST_ANYTHING_OUTPUT: output, FAST_ANYTHING_INPUT: inputFile },
  });
  const lines = existsSync(output)
    ? readFileSync(output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { status: done.status, stdout: done.stdout?.replace(/\r/g, ''), stderr: done.stderr, lines };
}

const driver = (body) => `source("lib.R", encoding = "UTF-8")\n${body}\n`;
function record(source, name, body) {
  const done = exec({ 'lib.R': probe(source, name, 'record'), 'app.R': driver(body) });
  assert.equal(done.status, 0, done.stderr);
  return done;
}
const replay = (source, name, body, input) =>
  exec({ 'lib.R': probe(source, name, 'replay'), 'app.R': driver(body) }, input);

test('discovers the functions of the real example', () => {
  const found = r.discover(fuzzy, 'fuzzy.R');
  assert.deepEqual(
    found.map((b) => [b.name, b.line, b.parameters]),
    [
      ['levenshtein', 4, ['json', 'json']],
      ['normalize', 23, ['json']],
      ['find_duplicates', 29, ['json', 'json']],
    ],
  );
  assert.equal(found[2].signature, 'find_duplicates=function(names,max_distance=2)');
});

test('offers only definitions it can wrap safely', () => {
  const source = [
    'unbraced <- function(x) x + 1',
    'dots <- function(...) { 1 }',
    'nse <- function(x) { substitute(x) }',
    'present <- function(x) { missing(x) }',
    'outer <- function(x) { total <<- x }',
    'if (TRUE) {\n  nested <- function(x) { x }\n}',
    'if (FALSE)\nconditional <- function(x) { x }',
    'piped <- function(x) { x } |> identity()',
    'twice <- function(x) { x }',
    'twice <- function(x) { x + 1 }',
    '# commented <- function(x) { x }',
    's <- "quoted <- function(x) { x }"',
    't <- r"(\nraw <- function(x) { x }\n)"',
    'ok <- \\(x, y = c(1, 2), z = "}") {\n  constructor <- x # }\n}',
  ].join('\n');
  assert.deepEqual(
    r.discover(source, 'lib.R').map((b) => b.name),
    ['ok'],
  );
  assert.deepEqual(r.discover('f <- function(x) { "open }', 'lib.R'), []);
  assert.deepEqual(r.discover('f <- function(x) { (x }', 'lib.R'), []);
  assert.deepEqual(r.discover(fuzzy, 'fuzzy.py'), []);
});

test('returns the whole source and rejects stale or repeated instrumentation', () => {
  const [target] = r.discover(fuzzy, 'fuzzy.R');
  for (const mode of ['record', 'replay']) {
    const probed = r.instrument(fuzzy, 'fuzzy.R', target, mode);
    const at = fuzzy.indexOf('\n}') + 2;
    assert.ok(probed.startsWith(fuzzy.slice(0, at)));
    assert.ok(probed.endsWith(fuzzy.slice(at)));
    assert.equal(r.instrument(probed, 'fuzzy.R', target, mode), undefined);
  }
  const changed = fuzzy.replace('function(a, b)', 'function(a, b, c)');
  assert.equal(r.instrument(changed, 'fuzzy.R', target, 'record'), undefined);
  assert.equal(r.instrument(`\n${fuzzy}`, 'fuzzy.R', target, 'record'), undefined);
  const inline = 'f <- function(x) { x }; y <- 1\r\n';
  assert.ok(probe(inline, 'f', 'record').endsWith('\n y <- 1\r\n'));
});

runtime('records the real example without changing what it prints', () => {
  const app = example('app.R');
  const plain = exec({ 'fuzzy.R': fuzzy, 'app.R': app });
  const probed = probe(fuzzy, 'levenshtein', 'record', 'fuzzy.R');
  const done = exec({ 'fuzzy.R': probed, 'app.R': app });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, plain.stdout);
  assert.equal(done.lines.length, 16);
  for (const { args, value, after, ns } of done.lines) {
    assert.equal(args.length, 2);
    assert.ok(args.every((arg) => typeof arg === 'string'));
    assert.ok(Number.isInteger(value) && ns >= 0);
    assert.deepEqual(after, args);
  }
});

runtime('records UTF-8 vectors and fills a constant default', () => {
  const body = `invisible(find_duplicates(c("Zo\\u00eb M\\u00fcller", "Zoe Muller", "\\u0141ukasz")))`;
  const [line] = record(fuzzy, 'find_duplicates', body).lines;
  assert.deepEqual(line.args, [['Zoë Müller', 'Zoe Muller', 'Łukasz'], 2]);
  assert.deepEqual(line.value, [[1, 2]]);
});

runtime('replays cases at the first call and stops the workload', () => {
  const cases = [
    [['José', 'Jose', 'Ann'], 1],
    [['a', 'b'], 0],
  ];
  const input = cases.map((c) => `${JSON.stringify(c)}\n`).join('');
  const body = 'find_duplicates(c("x", "y"))\ncat("workload continued\\n")';
  const done = replay(fuzzy, 'find_duplicates', body, input);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, '');
  assert.deepEqual(done.lines, [
    { value: [[1, 2]], after: cases[0] },
    { value: [], after: cases[1] },
  ]);
});

runtime('captures arguments before the function changes its copy', () => {
  const source = 'change <- function(x, tag = "t") {\n  x[1] <- 100\n  list(x = x, tag = tag)\n}\n';
  const body = 'v <- c(1, 2, 3)\ny <- change(v)\nstopifnot(identical(v, c(1, 2, 3)))';
  const [line] = record(source, 'change', body).lines;
  assert.deepEqual(line.args, [[1, 2, 3], 't']);
  assert.deepEqual(line.after, line.args);
  assert.deepEqual(line.value, { x: [100, 2, 3], tag: 't' });
});

runtime('skips values that cannot round-trip and keeps running', () => {
  const source = 'size <- function(x) {\n  length(x)\n}\n';
  const body = `cat(size(c(1, 2)), size(new.env()), size(factor("a")), size(c(a = 1)),
    size(c(1, NA)), size(0.5), size(matrix(1:4, 2)), size(1:3), size("ok"))`;
  const done = record(source, 'size', body);
  assert.equal(done.stdout, '2 0 1 1 2 1 4 3 1');
  assert.deepEqual(
    done.lines.map((line) => line.args),
    [
      [[1, 2]],
      [{ 'r:factor': { levels: ['a'], codes: [1] } }],
      [0.5],
      [{ 'r:matrix': { dim: [2, 2], data: { 'r:integer': [1, 2, 3, 4] } } }],
      ['ok'],
    ],
  );
});

runtime('records and replays data frames, factors, matrices and whole numbers inside lists', () => {
  const source = `total <- function(orders, options, grid) {
  keep <- orders$price >= options$minimum & orders$level == "high"
  list(sum = sum(orders$price[keep]), kinds = c(typeof(orders$id), typeof(options$limit), typeof(grid)),
    rows = orders[keep, c("id", "customer")], cells = grid * 2L)
}
`;
  const body = `orders <- data.frame(id = 1:3, customer = c("ada", "bob", "ada \\"q\\""), price = c(9.5, 1, 0.25),
  level = factor(c("high", "low", "high")), stringsAsFactors = FALSE)
a <- total(orders, list(minimum = 0.5, limit = 3L), matrix(1:4, 2))
named <- orders
rownames(named) <- c("x", "y", "z")
b <- total(named, list(minimum = 0.5, limit = 3L), matrix(1:4, 2))
cat(a$sum, b$sum)`;
  const done = record(source, 'total', body);
  assert.equal(done.stdout, '9.5 9.5');
  assert.equal(done.lines.length, 2);
  const [line, named] = done.lines;
  // Rows with names of their own keep them, and so do the rows a filter leaves.
  assert.deepEqual(named.args[0]['r:frame'].names, { 'r:character': ['x', 'y', 'z'] });
  assert.deepEqual(line.value.rows, {
    'r:frame': {
      rows: 1,
      columns: { id: { 'r:integer': [1] }, customer: { 'r:character': ['ada'] } },
      names: { 'r:integer': [1] },
    },
  });
  assert.deepEqual(line.args, [
    {
      'r:frame': {
        rows: 3,
        columns: {
          id: { 'r:integer': [1, 2, 3] },
          customer: { 'r:character': ['ada', 'bob', 'ada "q"'] },
          price: { 'r:double': [9.5, 1, 0.25] },
          level: { 'r:factor': { levels: ['high', 'low'], codes: [1, 2, 1] } },
        },
      },
    },
    { minimum: 0.5, limit: { 'r:integer': [3] } },
    { 'r:matrix': { dim: [2, 2], data: { 'r:integer': [1, 2, 3, 4] } } },
  ]);
  assert.deepEqual(line.value.kinds, ['integer', 'integer', 'integer']);
  assert.equal(line.value.sum, 9.5);

  const changed = structuredClone(line.args);
  changed[0]['r:frame'].columns.level['r:factor'].codes = [1, 1, 1];
  const again = replay(
    source,
    'total',
    body,
    [line.args, changed].map((args) => JSON.stringify(args) + '\n').join(''),
  );
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.lines[0].value, line.value);
  assert.equal(again.lines[1].value.sum, 10.5);

  // A column of another length, a code without a level or a missing field fails closed.
  for (const edit of [
    (args) => args[0]['r:frame'].columns.id['r:integer'].pop(),
    (args) => (args[0]['r:frame'].columns.level['r:factor'].codes[0] = 3),
    (args) => (args[0]['r:frame'].columns.id['r:integer'][0] = 1.5),
    (args) => delete args[0]['r:frame'].rows,
    (args) => (args[2]['r:matrix'].dim = [3, 2]),
    (args) => (args[0]['r:frame'].names = { 'r:character': ['x', 'x', 'y'] }),
  ]) {
    const bad = structuredClone(line.args);
    edit(bad);
    assert.notEqual(
      replay(source, 'total', body, JSON.stringify(bad) + '\n').status,
      0,
      JSON.stringify(bad),
    );
  }
});

runtime('keeps lists distinct from vectors', () => {
  const source = 'pair <- function(x) {\n  list(x[[1]], x[[1]])\n}\n';
  const body = 'a <- pair(list(1, 2))\nb <- pair(list(a = 3, b = "z"))';
  const { lines } = record(source, 'pair', body);
  assert.deepEqual(
    lines.map((line) => line.args),
    [[[1, 2]], [{ a: 3, b: 'z' }]],
  );
  assert.deepEqual(lines[0].value, { 'r:list': [1, 1] });
});

runtime('keeps the integer type seen at the first call', () => {
  const source = 'kind <- function(n) {\n  typeof(n)\n}\n';
  assert.deepEqual(record(source, 'kind', 'a <- kind(1:3)').lines[0].args, [[1, 2, 3]]);
  const done = replay(source, 'kind', 'kind(1:3)', '[[5,6]]\n[7]\n[[]]\n');
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(
    done.lines.map((line) => line.value),
    ['integer', 'integer', 'integer'],
  );
});

runtime('limits records, skips recursive calls and keeps visibility', () => {
  const source = 'fib <- function(n) {\n  if (n < 2) return(invisible(n))\n  fib(n - 1) + fib(n - 2)\n}\n';
  // Visibility is checked both while recording and after the record limit.
  const body = `a <- withVisible(fib(1))$visible
for (i in 1:20) x <- fib(10)
cat(a, x, withVisible(fib(0))$visible)`;
  const done = record(source, 'fib', body);
  assert.equal(done.stdout, 'FALSE 55 FALSE');
  assert.equal(done.lines.length, 16);
  assert.deepEqual(done.lines[0].args, [1]);
  assert.ok(done.lines.slice(1).every((line) => line.args[0] === 10 && line.value === 55));
});

runtime('treats replay data as data and fails closed', () => {
  const source = 'echo <- function(s) {\n  s\n}\n';
  const text = 'quit(status = 3); "\\ \n\t\u0001 Łukasz';
  const input = `${JSON.stringify([text])}\n["\\ud83d\\ude00\\u00e9"]\n`;
  const done = replay(source, 'echo', 'echo("seed")\ncat("continued")', input);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, '');
  assert.deepEqual(
    done.lines.map((line) => line.value),
    [text, '😀é'],
  );
  for (const bad of ['[system("x")]', '[1,]', '[9007199254740993]', '["a"] 1', '{"a":1}', '[1,2]']) {
    const failed = replay(source, 'echo', 'echo("seed")\ncat("continued")', `${bad}\n`);
    assert.equal(failed.status, 70, bad);
    assert.equal(failed.stdout, '', bad);
    assert.deepEqual(failed.lines, [], bad);
  }
});
