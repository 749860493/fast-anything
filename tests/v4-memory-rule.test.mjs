import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { transform } from '../dist/ts/rewrites.js';

const target = { file: 'sum.ts', name: 'sum', line: 1 };
const source = `export function sum(values: readonly number[]) {
  const amounts: number[] = [];
  for (const x of values) {
    amounts.push(x * 15);
  }
  return amounts.reduce((a, b) => a + b, 0);
}`;

function load(text) {
  const js = stripTypeScriptTypes(text, { mode: 'strip' });
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}
test('a negative numeric constant remains a Number and a negated variable may be BigInt', async () => {
  const negative = source.replace('x * 15', 'x * -1');
  const hit = transform(negative, target);
  assert.equal(hit?.rule.id, 'stream-sum');
  assert.equal((await load(hit.source)).sum([1, -7, 4]), 2);
  assert.equal(transform(source.replace('x * 15', 'x * -x'), target), undefined);
});

test('stream-sum keeps numeric order, empty and exceptional values, comments and CRLF', async () => {
  const text = source.replace('for (', '// Convert each reading.\n  for (').replaceAll('\n', '\r\n');
  const patch = transform(text, target);
  assert.equal(patch?.rule.id, 'stream-sum');
  assert.equal(patch.rule.line, 5);
  assert.equal(
    patch.source,
    text
      .replace('const amounts: number[] = []', 'let amounts = 0')
      .replace('amounts.push(x * 15)', 'amounts += x * 15')
      .replace('amounts.reduce((a, b) => a + b, 0)', 'amounts'),
  );
  assert.equal(transform(patch.source, target), undefined);
  const original = (await load(text)).sum;
  const rewritten = (await load(patch.source)).sum;
  for (const input of [
    [],
    [-0],
    [1e30, -1e30, 0.125],
    [2, 0, -4.25],
    [NaN],
    [Infinity, -Infinity],
    [1, , 3],
    [null, '4'],
    Object.freeze([1, 2, 3]),
    new Float64Array([-0.5, 1.5]),
  ]) {
    const before = structuredClone(input);
    assert.deepEqual(rewritten(input), original(input));
    assert.deepEqual(input, before);
  }
  for (const fn of [original, rewritten]) {
    const seen = [];
    function* samples() {
      try {
        yield {
          valueOf() {
            seen.push('read');
            return 3;
          },
        };
        yield 1n;
        seen.push('too late');
      } finally {
        seen.push('closed');
      }
    }
    assert.throws(() => fn(samples()), TypeError);
    assert.deepEqual(seen, ['read', 'closed']);
  }
});

test('quarterly energy example rewrites the measured function and preserves unrounded charges', async () => {
  const text = readFileSync(new URL('../examples/v4-memory/energy.mjs', import.meta.url), 'utf8');
  const symbol = { file: 'energy.mjs', name: 'forecastCents', line: 2 };
  const patch = transform(text, symbol);
  assert.equal(patch?.rule.id, 'stream-sum');
  const old = await load(text),
    next = await load(patch.source);
  const dailyWatts = Object.freeze(Array.from({ length: 5760 }, (_, i) => 200 + ((i * 37) % 2800)));
  const quarter = Object.freeze(Array.from({ length: 2160 }, (_, i) => 12 + ((i * 7) % 17)));
  for (const [watts, prices] of [
    [dailyWatts, quarter],
    [dailyWatts, []],
    [[0], [1]],
    [
      [-25, 33],
      [10, -5],
    ],
    [[], [1]],
  ])
    assert.deepEqual(next.forecastCents(watts, prices), old.forecastCents(watts, prices));
});

test('stream-sum declines escaping arrays, changed callbacks and late conversions', () => {
  for (const [from, to] of [
    ['x * 15', 'x'],
    ['x * 15', 'x * x'],
    ['x * 15', 'x + 1'],
    ['x * 15', 'x.valueOf() * 2'],
    ['x * 15', 'eval("amounts") * 15'],
    ['x * 15', 'amounts.length * 2'],
    ['x * 15', 'x * 15, 2'],
    ['x * 15', '/* keep */ x * 15'],
    ['x * 15', '...values'],
    ['const amounts', 'let amounts'],
    ['= [];', '= [10];'],
    ['for (', 'publish(amounts); for ('],
    ['for (', 'const copy = amounts; for ('],
    ['for (', 'amounts.push = custom; for ('],
    ['const x of values', 'const amounts of values'],
    ['const x of values', 'const x of amounts'],
    ['amounts.push', 'amounts["push"]'],
    ['amounts.push', 'if (x) amounts.push'],
    ['a + b', 'b + a'],
    ['a + b', 'a - b'],
    ['(a, b)', 'async (a, b)'],
    ['(a, b)', '(a,b,i)'],
    ['a + b, 0', 'a + b, 1'],
    ['.reduce(', '.reduceRight('],
    ['function sum', 'async function sum'],
    ['function sum', 'function* sum'],
  ]) {
    const changed = source.replace(from, to);
    assert.notEqual(changed, source);
    assert.notEqual(transform(changed, target)?.rule.id, 'stream-sum', changed);
  }
});
