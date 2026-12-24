import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ocaml } from '../dist/calls/ocaml.js';
import { answers, compare, records, suite, verifyBaseline } from '../dist/calls/evidence.js';

const sample = `(* let fake (x : int) : int = x *)
let banner = "let fake2 (x : int) : int = x *)"
let raw = {id|(* let fake3 (x : int) : int = |}|id}
let quote = '"'

(** Sum with an offset. *)
let rec score (xs : int list) (n : int) (flag : bool) : int =
  let n = n in
  let bonus = match xs with [] -> 0 | _ :: _ -> 1 in
  if n = -99 then failwith "oops"
  else if n = 2 then score xs 1 flag
  else if n = 1 then max_int
  else if flag then List.fold_left ( + ) n xs + bonus - bonus
  else 0

let () =
  assert (score [] max_int false = 0);
  assert (try ignore (score [] (-99) false); false with Failure _ -> true);
  for _ = 1 to 20 do
    assert (score [ -3; 1 ] 2 true = max_int)
  done;
  print_endline "done"
`;

test('discovers typed top-level definitions with a whitespace-independent signature', () => {
  const [binding, ...rest] = ocaml.discover(sample, 'sample.ml');
  assert.deepEqual(rest, []);
  assert.deepEqual(binding, {
    name: 'score',
    line: 7,
    parameters: ['ints', 'int', 'bool'],
    signature: 'let score ( xs : int list ) ( n : int ) ( flag : bool ) : int',
  });
  const reformatted = sample.replace(
    'let rec score (xs : int list) (n : int)',
    'let rec score (xs:int list) (* n *)\n  (n:int)',
  );
  assert.equal(ocaml.discover(reformatted, 'sample.ml')[0].signature, binding.signature);
  assert.equal(ocaml.discover(sample.replaceAll('\n', '\r\n'), 'sample.ml')[0].line, 7);
  for (const source of [
    'let f (x : int) : int = x',
    'let f (_ : bool) : unit = ()',
    "type 'a box = 'a list\nlet q = '\\''\nlet f' (x : int) : int = x",
    'let f (x : int) : bool = let y = x and z = 1 in y = z\nlet () = ()',
    'let f (x : int) : int =\nlet open List in\nlength [ x ]',
    'let f (x : int) : int = match x with\n| exception Not_found -> 0\n| y -> y\ntype t = int',
    'let f (x : int) : int = x [@@inline]\n  let g y = y',
    '#!/usr/bin/env ocaml\nlet f (x : int) : int = x',
  ])
    assert.equal(ocaml.discover(source, 'x.ml').length, 1, source);
});

test('rejects unsupported, nested, ambiguous and malformed declarations', () => {
  for (const source of [
    'let f x = x',
    'let f (x : int) = x',
    'let f (x : float) : float = x',
    'let f (x : int array) : int = 0',
    'let f ~(x : int) : int = x',
    'let f () : int = 1',
    'let f (x : int) y : int = x',
    'let f (x : int) : int -> int = fun y -> x + y',
    'let _ (x : int) : int = x',
    '  let f (x : int) : int = x',
    'module M = struct\nlet f (x : int) : int = x\nend',
    'let g () =\nlet f (x : int) : int = x in\nf 1',
    'let rec f (x : int) : int = g x\nand g (x : int) : int = f x',
    'let f (x : int) : int = x\nlet f (x : int) : int = x + 1',
    'let f (x : int) : int = x\nlet[@inline] f y = y',
    'let f (x : int) : int = x\n  type t = int',
    '(* let f (x : int) : int = x *)',
    '(* "*)" let f (x : int) : int = x *)',
    'let s = "\nlet f (x : int) : int = x\n"',
    'let s = {q|\nlet f (x : int) : int = x\n|q}',
    'let f (x : int) : int = x\n(* unterminated',
    'let f (x : int) : int = x\nlet s = "unterminated',
    'let f (x : int) : int = (x',
    'let f (x : int) : int =',
  ])
    assert.deepEqual(ocaml.discover(source, 'x.ml'), [], source);
  assert.deepEqual(ocaml.discover('let f (x : int) : int = x', 'x.mli'), []);
});

test('instrumentation shadows the target in place and declines stale bindings', () => {
  const source = 'let f (x : int) : int = x;;\nprint_endline "after"\n';
  const [binding] = ocaml.discover(source, 'x.ml');
  for (const mode of ['record', 'replay']) {
    const result = ocaml.instrument(source, 'x.ml', binding, mode);
    assert.ok(result.startsWith('module Fav4_probe = struct\n'));
    assert.ok(result.includes('let f (x : int) : int = x\n\nlet f fav4a0 =\n'));
    assert.ok(result.endsWith('[@@ocaml.warning "-a"]\n;;\nprint_endline "after"\n'));
    assert.equal(ocaml.instrument(result, 'x.ml', binding, mode), undefined);
    for (const changed of [
      source.replace('(x : int)', '(x : bool)'),
      source.replace(': int =', ': bool ='),
      source.replace('(x : int)', '(y : int)'),
      '\n' + source,
    ])
      assert.equal(ocaml.instrument(changed, 'x.ml', binding, mode), undefined, changed);
  }
});

const missing = spawnSync('ocamlc', ['-version']).status !== 0 && 'ocamlc unavailable';

function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'fa-ocaml-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const input = join(cwd, 'in.jsonl'),
    output = join(cwd, 'out.jsonl');
  const env = { ...process.env, FAST_ANYTHING_INPUT: input, FAST_ANYTHING_OUTPUT: output };
  const run = (command, args) => spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 90000 });
  return {
    build(source) {
      writeFileSync(join(cwd, 'sample.ml'), source);
      // Warnings are errors: the probe must survive strict project builds.
      const flags = ['-strict-sequence', '-w', '+a-4-40-41-42-44-45-70', '-warn-error', '+a'];
      const made = run('ocamlc', [...flags, '-o', 'sample.exe', 'sample.ml']);
      assert.equal(made.status, 0, made.stdout + made.stderr);
    },
    execute(payload, status = 0) {
      writeFileSync(input, payload);
      writeFileSync(output, '');
      const result = run(join(cwd, 'sample.exe'), []);
      assert.equal(result.status, status, result.stdout + result.stderr);
      assert.equal(result.stderr, '');
      return { stdout: result.stdout.trim(), data: readFileSync(output, 'utf8') };
    },
  };
}

test('records, replays and detects changed candidates with ocamlc', { skip: missing }, (t) => {
  const { build, execute } = workspace(t);
  const [binding] = ocaml.discover(sample, 'sample.ml');
  build(ocaml.instrument(sample, 'sample.ml', binding, 'record'));
  const recorded = execute('');
  assert.equal(recorded.stdout, 'done');
  const rows = records(recorded.data, binding);
  const args = [[-3, 1], 2, true];
  // The wide argument, the raising call and the recursive calls are not rows.
  assert.equal(rows.length, 16);
  for (const row of rows) assert.deepEqual(row, { args, value: '4611686018427387903', after: args });

  const cases = suite(binding, rows);
  const replay = (source) => {
    const [current] = ocaml.discover(source, 'sample.ml');
    build(ocaml.instrument(source, 'sample.ml', current, 'replay'));
    const result = execute(cases.payload);
    assert.equal(result.stdout, '');
    return answers(result.data, cases, false);
  };
  const reference = replay(sample);
  verifyBaseline(rows, cases, reference);
  compare(reference, replay(sample.replace('List.fold_left ( + ) n xs', 'List.fold_right ( + ) xs n')));
  assert.throws(
    () => compare(reference, replay(sample.replace('+ bonus - bonus', '+ bonus'))),
    /return value/,
  );

  build(ocaml.instrument(sample, 'sample.ml', binding, 'replay'));
  for (const bad of [
    '',
    '\n',
    '[1]',
    '[[],-99,true]',
    '[[],9007199254740992,true]',
    '[[null],0,true]',
    '[[],1.5,true]',
    '[[],01,true]',
    '[[1,],0,true]',
    '[[],0,1]',
    '[[],0,true]x',
    '[[],0,(exit 0)]',
  ])
    assert.deepEqual(execute(bad && bad + '\n', 2), { stdout: '', data: '' }, bad);
});

test('encodes every supported result type with ocamlc', { skip: missing }, (t) => {
  const { build, execute } = workspace(t);
  const source = `let reverse (xs : int list) : int list = List.rev xs
let negate (flag : bool) : bool = not flag
let touch (n : int) : unit = ignore n

let () =
  assert (reverse [ 1; 2 ] = [ 2; 1 ]);
  assert (negate false);
  touch 3
`;
  const found = ocaml.discover(source, 'sample.ml');
  for (const [name, args, value] of [
    ['reverse', [[1, 2]], [2, 1]],
    ['negate', [false], true],
    ['touch', [3], null],
  ]) {
    const binding = found.find((b) => b.name === name);
    build(ocaml.instrument(source, 'sample.ml', binding, 'record'));
    assert.deepEqual(records(execute('').data, binding), [{ args, value, after: args }]);
    build(ocaml.instrument(source, 'sample.ml', binding, 'replay'));
    assert.deepEqual(JSON.parse(execute(JSON.stringify(args) + '\n').data), { value, after: args });
  }
});
