import assert from 'node:assert/strict';
import { forecastCents } from './energy.mjs';

assert.equal(forecastCents([900], []), 0);
assert.equal(forecastCents([0], [25]), 0);
assert.ok(Math.abs(forecastCents([1000], [12]) - 12) < 1e-10);
const mixed = Object.freeze([1000, 0]);
assert.ok(Math.abs(forecastCents(mixed, [20, 12]) - 16) < 1e-10);
assert.ok(Math.abs(forecastCents([2000], [-4]) + 8) < 1e-10);
