import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from './worker.js';

const mode = process.env.FAST_ANYTHING_MODE;
const probing = mode === 'record' || mode === 'replay';
const samples = [
  [[40, 82, 91, 67], 80],
  [[97, 88, 85], 90],
  [[13, 30, 42], 75],
  [[], 65],
];
const calls =
  mode === 'replay'
    ? readFileSync(0, 'utf8')
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line))
    : samples;
const percent = (n) => Number.isInteger(n) && n >= 0 && n <= 100;
assert.ok(
  calls.length <= 48 &&
    calls.every(
      (args) =>
        Array.isArray(args) &&
        args.length === 2 &&
        Array.isArray(args[0]) &&
        args[0].length <= 300000 &&
        args[0].every(percent) &&
        percent(args[1]),
    ),
);

const app = worker.Elm.Main.init({ flags: null });
function count(args) {
  return new Promise((resolve) => {
    const receive = (value) => {
      app.ports.count.unsubscribe(receive);
      resolve(value);
    };
    app.ports.count.subscribe(receive);
    app.ports.readings.send(args);
  });
}

// Keep a single request in flight so every response belongs to its input.
let total = 0;
for (const args of calls) {
  const value = await count(args);
  assert.ok(Number.isInteger(value) && value >= 0 && value <= args[0].length);
  total += value;
  if (probing) {
    console.log(JSON.stringify({ ...(mode === 'record' ? { args } : {}), value, after: args }));
  }
}
if (!probing) console.log(total);
