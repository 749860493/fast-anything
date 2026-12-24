import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { haskell } from '../dist/calls/haskell.js';

const sample = `{-# LANGUAGE BangPatterns #-}
module Sample (total, flag) where

import Data.List (foldl')

{- ghost :: Int -> Int
ghost x = x -}
total :: [Int] -> Integer
total xs = foldl' (\\acc x -> acc + toInteger x) 0 xs

flag
  :: Int -- the value
  -> Bool
flag !n = n > 0 && odd n

note = "note :: Int -> Int\\
\\note x = x"
`;
const simple = 'f :: Int -> Int\nf x = x\n';

test('haskell discovers monomorphic declarations and ignores comments and literals', () => {
  assert.deepEqual(haskell.discover(sample, 'Sample.hs'), [
    { name: 'total', line: 8, parameters: ['ints'], signature: 'Sample.total::[Int]->Integer' },
    { name: 'flag', line: 11, parameters: ['int'], signature: 'Sample.flag::Int->Bool' },
  ]);
  assert.equal(haskell.discover('﻿' + simple, 'M.hs').length, 1);
});

test('haskell declines unsafe and unsupported forms', () => {
  assert.equal(haskell.discover(simple, 'M.hs').length, 1);
  assert.deepEqual(haskell.discover(simple, 'M.lhs'), []);
  for (const source of [
    'f x = x',
    'f :: a -> a\nf x = x',
    'f :: Num a => a -> a\nf x = x',
    'f :: Double -> Int\nf _ = 0',
    'f :: Int -> IO Int\nf x = pure x',
    'f :: Int -> Maybe Int\nf x = Just x',
    'f :: (Int -> Int) -> Int\nf g = g 1',
    'f :: Int\nf = 1',
    'f :: Int -> Int\nf = negate',
    'f, g :: Int -> Int\nf x = x\ng x = x',
    'f :: Int -> Int -> Int\nx `f` y = x + y',
    'infixl 6 `f`\nf :: Int -> Int -> Int\nf x _ = x',
    '{-# INLINE f #-}\n' + simple,
    '{-# LANGUAGE CPP #-}\n' + simple,
    '{-# LANGUAGE Strict #-}\n' + simple,
    '{-# OPTIONS_GHC -F -pgmF tool #-}\n' + simple,
    '#define X 1\n' + simple,
    'module M where {\n' + simple + '}',
    'f :: Int -> Int\nf x =\n\tx',
    'data Int = Z\n' + simple,
    'import Prelude hiding (Int)\n' + simple,
    simple + 'g = 1\nf y = y',
    simple + 'f :: Int -> Int',
    simple + 'g = 2; f 0 = 1',
    'main :: Int -> Int\nmain x = x',
    'faCallsGate = 1\n' + simple,
    '{- unterminated\n' + simple,
    'x = "f :: Int -> Int\\nf x = x"',
    'f :: Int -> Int; f x = x',
  ])
    assert.deepEqual(haskell.discover(source, 'M.hs'), [], source);
});

test('haskell rejects a stale or changed binding and never instruments twice', () => {
  const [binding] = haskell.discover(simple, 'M.hs');
  for (const change of [
    { name: 'g' },
    { line: 2 },
    { signature: 'Main.f::Int->Bool' },
    { parameters: ['bool'] },
    { parameterLengths: [1] },
  ])
    assert.equal(haskell.instrument(simple, 'M.hs', { ...binding, ...change }, 'record'), undefined);
  assert.equal(
    haskell.instrument(simple.replace('Int -> Int', 'Int -> Bool'), 'M.hs', binding, 'record'),
    undefined,
  );
  for (const mode of ['record', 'replay']) {
    const once = haskell.instrument(simple, 'M.hs', binding, mode);
    assert.deepEqual(haskell.discover(once, 'M.hs'), []);
    assert.equal(haskell.instrument(once, 'M.hs', binding, mode), undefined);
  }
});

test('haskell keeps the module intact around the injected wrapper', () => {
  const [total] = haskell.discover(sample, 'Sample.hs');
  const out = haskell.instrument(sample, 'Sample.hs', total, 'record');
  assert.ok(out.indexOf('{-# OPTIONS_GHC -w #-}') < out.indexOf('module Sample'));
  assert.match(out, /\) where\nimport qualified Control\.Concurrent\.MVar as FaCallsM\n/);
  assert.match(out, /\nimport Prelude\n/);
  assert.match(out, /\{-# NOINLINE total #-\}\ntotal faCallsA0 =\n/);
  assert.match(out, / {2}where\n {4}total :: \[Int\] -> Integer\n {4}total xs = foldl'/);
  assert.ok(out.includes('\nflag\n  :: Int -- the value\n'));

  const explicit = ('import Prelude hiding (lookup)\n' + simple).replaceAll('\n', '\r\n');
  const [binding] = haskell.discover(explicit, 'M.hs');
  for (const mode of ['record', 'replay']) {
    const result = haskell.instrument(explicit, 'M.hs', binding, mode);
    assert.equal(result.match(/^import Prelude/gm).length, 1);
    assert.doesNotMatch(result, /(?<!\r)\n/);
  }
});

const ghc = process.env.FAST_ANYTHING_GHC || 'ghc';
const available = spawnSync(ghc, ['--numeric-version'], { timeout: 60000 }).status === 0;
const exe = process.platform === 'win32' ? 'app.exe' : 'app';
const max = Number.MAX_SAFE_INTEGER;

// An ordinary optimized build of Main.hs with one instrumented file.
function project(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), 'fa-haskell-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const input = join(cwd, 'in.jsonl'),
    output = join(cwd, 'out.jsonl');
  const env = { ...process.env, FAST_ANYTHING_INPUT: input, FAST_ANYTHING_OUTPUT: output };
  for (const [file, text] of Object.entries(files)) writeFileSync(join(cwd, file), text);
  return {
    build(target, name, mode, flags = []) {
      const binding = haskell.discover(files[target], target).find((b) => b.name === name);
      assert.ok(binding, name);
      writeFileSync(join(cwd, target), haskell.instrument(files[target], target, binding, mode));
      const args = ['-O2', '-fforce-recomp', '-outputdir', 'obj', '-o', exe, ...flags, 'Main.hs'];
      const result = spawnSync(ghc, args, { cwd, encoding: 'utf8', timeout: 180000 });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    },
    run(status = 0, cases = '') {
      writeFileSync(input, cases);
      writeFileSync(output, '');
      const result = spawnSync(join(cwd, exe), [], { cwd, env, encoding: 'utf8', timeout: 60000 });
      assert.equal(result.status, status, result.stdout + result.stderr);
      assert.equal(result.stderr, '');
      const rows = readFileSync(output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return { stdout: result.stdout.replace(/\r/g, ''), rows };
    },
  };
}
const jsonl = (cases) => cases.map((args) => JSON.stringify(args) + '\n').join('');
function recorded(rows) {
  return rows.map(({ ns, ...row }) => {
    assert.ok(Number.isSafeInteger(ns) && ns >= 0);
    return row;
  });
}
const same = (args, value) => ({ args, value, after: args });

test('haskell records sixteen outer calls and replays typed cases without the workload', (t) => {
  if (!available) return t.skip('ghc unavailable');
  const p = project(t, {
    'Main.hs': `{-# OPTIONS_GHC -Wall #-}
module Main (main) where

import Control.Monad (forM_)

-- Clashes with a Prelude name: the probe may only use qualified references.
lines :: Int
lines = 20

score :: [Int] -> Int -> Bool -> Integer
score xs n flag
  | n == 2 = score xs 1 flag
  | n == 1 = 9223372036854775807
  | flag = toInteger (sum xs + n)
  | otherwise = 0

main :: IO ()
main = do
  forM_ [1 .. Main.lines] $ \\i -> print (score [-3, i] 2 True)
  putStrLn "done"
`,
  });
  const strict = ['-Wall', '-Werror'];
  p.build('Main.hs', 'score', 'record', strict);
  const run = p.run();
  assert.equal(run.stdout, '9223372036854775807\n'.repeat(20) + 'done\n');
  assert.deepEqual(
    recorded(run.rows),
    Array.from({ length: 16 }, (_, i) => same([[-3, i + 1], 2, true], '9223372036854775807')),
  );

  p.build('Main.hs', 'score', 'replay', strict);
  const cases = [
    [[-3, 1], 2, true],
    [[], 0, false],
    [[max, max], 5, true],
    [[-3, 1], -2, true],
  ];
  const values = ['9223372036854775807', 0, String(2n * BigInt(max) + 5n), -4];
  const replay = p.run(0, jsonl(cases));
  assert.equal(replay.stdout, '');
  assert.deepEqual(
    replay.rows,
    cases.map((after, i) => ({ value: values[i], after })),
  );
  for (const bad of [
    '[1]',
    '[[1],2]',
    '[[1],2,1]',
    '[[1.5],2,true]',
    '[[01],2,true]',
    '[[1],9007199254740992,true]',
    '[[1], 2,true]',
    '[[1],2,true]x',
    '[[error "x"],0,true]',
  ])
    assert.deepEqual(p.run(2, bad + '\n'), { stdout: '', rows: [] }, bad);
});

test('haskell preserves laziness for unused infinite and undefined arguments', (t) => {
  if (!available) return t.skip('ghc unavailable');
  // Headerless CRLF program with its own explicit Prelude import.
  const p = project(t, {
    'Main.hs': `import Prelude hiding (lookup)

lookup :: Bool -> [Int] -> [Int] -> Int
lookup True left _ = length left
lookup False _ right = length right

main :: IO ()
main = do
  print (lookup True [1, 2] (repeat 0))
  print (lookup True [3] undefined)
  print (lookup False (error "unused") [4, 5, 6])
  print (lookup True [7] [8])
`.replaceAll('\n', '\r\n'),
  });
  p.build('Main.hs', 'lookup', 'record');
  const run = p.run();
  assert.equal(run.stdout, '2\n1\n3\n1\n');
  assert.deepEqual(recorded(run.rows), [same([true, [7], [8]], 1)]);
});

test('haskell skips infinite results while recording and fails closed on replay', (t) => {
  if (!available) return t.skip('ghc unavailable');
  const p = project(t, {
    'Main.hs': `module Main (main) where

nats :: Int -> [Int]
nats n = n : nats (n + 1)

main :: IO ()
main = print (take 3 (nats 5))
`,
  });
  p.build('Main.hs', 'nats', 'record');
  assert.deepEqual(p.run(), { stdout: '[5,6,7]\n', rows: [] });
  p.build('Main.hs', 'nats', 'replay');
  assert.deepEqual(p.run(2, '[0]\n'), { stdout: '', rows: [] });
});

test('haskell handles equations, layout, list results and mutual recursion in a module', (t) => {
  if (!available) return t.skip('ghc unavailable');
  const p = project(t, {
    'Tally.hs': `module Tally
  ( tally
  , doubled
  , steps
  ) where

tally :: [Integer] -> Integer
tally [] = 0
tally (x : rest) = x + tally rest

doubled :: [Int] -> [Int]
doubled [] = []
doubled (x : rest) = case x of 0 -> 0 : next
${' '.repeat(31)}_ -> x * 2 : next
  where next = doubled rest

steps :: Int -> Int
steps 0 = 0
steps n = 1 + hop (n - 1)

hop :: Int -> Int
hop 0 = 0
hop n = 1 + steps (n - 1)
`,
    'Main.hs': `import Tally

main :: IO ()
main = do
  print (tally [1, 2, 3])
  print (doubled [0, 4])
  print (steps 5)
`,
  });
  const wide = String(2n * BigInt(max));
  for (const [name, record, cases, values] of [
    ['tally', same([[1, 2, 3]], 6), [[[]], [[max, max]]], [0, wide]],
    ['doubled', same([[0, 4]], [0, 8]), [[[5, 0, -1]], [[max]]], [[10, 0, -2], [wide]]],
    ['steps', same([5], 5), [[7]], [7]],
  ]) {
    p.build('Tally.hs', name, 'record');
    const run = p.run();
    assert.equal(run.stdout, '6\n[0,8]\n5\n');
    assert.deepEqual(recorded(run.rows), [record], name);
    p.build('Tally.hs', name, 'replay');
    assert.deepEqual(
      p.run(0, jsonl(cases)).rows,
      cases.map((after, i) => ({ value: values[i], after })),
      name,
    );
  }
});
