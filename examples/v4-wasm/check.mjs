import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { instance } = await WebAssembly.instantiate(readFileSync('distance.wasm'));
const { distance } = instance.exports;
assert.equal(typeof distance, 'function');
assert.equal(distance.length, 2);

const mode = process.env.FAST_ANYTHING_MODE;
if (mode === 'replay') {
  for (const line of readFileSync(0, 'utf8').trimEnd().split('\n')) {
    const args = JSON.parse(line);
    // Reject invalid inputs before JavaScript can coerce them to i32.
    assert.ok(
      Array.isArray(args) &&
        args.length === 2 &&
        args.every((x) => Number.isInteger(x) && x >= -2147483648 && x <= 2147483647),
    );
    console.log(JSON.stringify({ value: distance(...args), after: args }));
  }
} else if (process.argv.includes('--test')) {
  assert.equal(distance(5, 5), 0);
  assert.equal(distance(12, 3), 4);
  assert.equal(distance(-1, 0), 32);
  assert.equal(distance(-2147483648, 1), 2);
} else {
  const signatures = [
    [12, 3],
    [-2147483648, 1],
    [0, -1],
    [1431655765, -1431655766],
  ];
  let checksum = 0;
  for (let batch = 0; batch < 200000; batch++) {
    for (const args of signatures) {
      const value = distance(args[0], args[1]);
      if (mode === 'record' && batch === 0) console.log(JSON.stringify({ args, value, after: args }));
      checksum += value;
    }
  }
  if (mode !== 'record') console.log(checksum);
}
