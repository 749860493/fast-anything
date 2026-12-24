import { strict as assert } from 'node:assert';
import { shippingLabels } from './manifest.mjs';

const order = Object.freeze({ number: 31, zone: 'NE', paid: true, units: 2 });
const skipped = Object.freeze({ ...order, paid: false });
const mix = Object.freeze([order, skipped, { ...order, units: 0 }, , order]);
assert.deepEqual(shippingLabels(mix), ['NE-31-2', 'NE-31-2']);
assert.deepEqual(shippingLabels([]), []);
assert.notEqual(shippingLabels(mix), shippingLabels(mix));
assert.throws(() => shippingLabels([null]), TypeError);
const retained = [];
const custom = {
  reduce(fn, first) {
    const second = fn(first, order);
    retained.push(first, second, fn(second, order));
    return retained.at(-1);
  },
};
assert.deepEqual(shippingLabels(custom), ['NE-31-2', 'NE-31-2']);
assert.deepEqual(
  retained.map((list) => list.length),
  [0, 1, 2],
);
