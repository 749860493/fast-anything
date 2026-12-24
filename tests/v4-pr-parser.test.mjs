import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnit } from '../src/ts/syntax.ts';

test('the source index retains function names and extents across JS and typed declarations', () => {
  const text = [
    'export function first(x: number) {',
    '  return x + 1;',
    '}',
    'const second = (x: number) => x * 2;',
    'class Totals { sum(x: number) { return x; } }',
  ].join('\n');
  const symbols = (file, source) => parseUnit(file, source).functions.map((f) => [f.name, f.line, f.end]);
  const expected = [
    ['first', 1, 3],
    ['second', 4, 4],
    ['sum', 5, 5],
  ];
  assert.deepEqual(symbols('module.ts', text), expected);
  assert.deepEqual(symbols('module.mjs', text.replaceAll(': number', '')), expected);
  assert.throws(() => symbols('incomplete.ts', 'function ('));
});
