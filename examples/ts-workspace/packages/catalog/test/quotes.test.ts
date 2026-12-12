import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { firstQuotes } from '../src/orders.ts';
const line = (sku: string, amount: number) => ({ sku, amount, warehouse: 'IT' });

test('preserves order and identity, keeps the first quote', () => {
  const a = line(' Fé-12 ', 10), b = line('other', 20);
  const items = Object.freeze([a, b, line('FE\u0301-12', 30)]);
  const result = firstQuotes(items);
  assert.deepEqual(result, [a, b]);
  assert.equal(result[0], a);
  assert.equal(items.length, 3);
});
test('handles empty fields and special names', () => {
  assert.deepEqual(firstQuotes([]), []);
  assert.equal(firstQuotes([line('', 1), line(' ', 2)]).length, 1);
  assert.equal(firstQuotes([line('__proto__', 2), line('constructor', 3)]).length, 2);
});
