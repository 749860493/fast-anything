import test from 'node:test';
import assert from 'node:assert/strict';
import { forecastCents } from './energy.mjs';

test('charges only metered consumption', () => {
  assert.equal(forecastCents([900], []), 0);
  assert.equal(forecastCents([0], [25]), 0);
  assert.ok(Math.abs(forecastCents([1000], [12]) - 12) < 1e-10);
});

test('applies each hourly price without mutating meter data', () => {
  const mixed = Object.freeze([1000, 0]);
  const prices = Object.freeze([20, 12]);
  assert.ok(Math.abs(forecastCents(mixed, prices) - 16) < 1e-10);
});

test('credits negative prices and carries the daily profile across midnight', () => {
  assert.ok(Math.abs(forecastCents([2000], [-4]) + 8) < 1e-10);
  const day = Array.from({ length: 24 * 240 }, (_, i) => (i < 240 ? 1000 : 0));
  const rates = Array.from({ length: 25 }, (_, i) => (i === 24 ? 30 : 10));
  assert.ok(Math.abs(forecastCents(day, rates) - 40) < 1e-10);
});
