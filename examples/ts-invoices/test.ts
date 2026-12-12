import assert from 'node:assert/strict';
import {allowedAccounts} from './filter.ts';
import {formatTotals} from './format.ts';

assert.deepEqual(allowedAccounts([2, 1, 2, 4], [2, 4]), [2, 2, 4]);
assert.deepEqual(allowedAccounts([NaN, -0, 0, 5], [NaN, 0]), [NaN, -0, 0]);
assert.deepEqual(allowedAccounts([], []), []);
assert.deepEqual(formatTotals([0, 123, -1]), ['$0.00', '$1.23', '-$0.01']);
assert.deepEqual(formatTotals([]), []);
