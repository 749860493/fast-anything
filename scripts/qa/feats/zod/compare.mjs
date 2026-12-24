// Separate from the timed workload. No project-generated oracle or replay files.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

const load = async (root) => {
  const dir = join(root, 'packages/zod/src/v4');
  const { getEnumValues } = await import(pathToFileURL(join(dir, 'core/util.ts')));
  const z = await import(pathToFileURL(join(dir, 'index.ts')));
  return { getEnumValues, schema: z.enum };
};
const [original, candidate] = await Promise.all(process.argv.slice(2).map(load));
const hash = createHash('sha256');
let count = 0,
  parses = 0;
const record = (value) =>
  hash.update(inspect(value, { depth: null, maxArrayLength: null, breakLength: Infinity })).update('\n');

function check(entries, tests) {
  const left = original.getEnumValues(entries),
    right = candidate.getEnumValues(entries);
  assert.deepStrictEqual(right, left);
  record(left);
  const a = original.schema(entries),
    b = candidate.schema(entries);
  const parse = (schema, value) => {
    const r = schema.safeParse(value);
    return r.success ? ['ok', r.data] : ['error', r.error.issues];
  };
  for (const x of tests) {
    const expected = parse(a, x);
    assert.deepStrictEqual(parse(b, x), expected);
    record(expected);
    parses++;
  }
  count++;
}

for (const [group, size] of [128, 512, 2048, 4096].entries()) {
  const obj = {};
  for (let i = 0; i < size; i++) {
    const name = 'STATUS_' + group + '_' + i;
    obj[name] = i;
    obj[i] = name;
  }
  check(obj, [0, 11, 127, 254, 1024, 3100, 'STATUS_0_0', -1]);
}
const keys = [
  '0',
  '-0',
  '01',
  '1',
  '-1',
  '2',
  'Infinity',
  'NaN',
  '0x10',
  '1e2',
  '1.0',
  '',
  ' ',
  'a',
  '☂',
  '__proto__',
  'constructor',
];
const values = [0, -0, NaN, Infinity, -Infinity, 1, 2, -1, 16, 100, 0.5, '1', '', 'red', 'red', '🟠'];
// Seeded synthetic cases include duplicate values, numeric coercions, signed
// zero and NaN. Alternate ordinary and null-prototype dictionaries.
let seed = 493;
function rand() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed >>> 8;
}
for (let i = 0; i < 4096; i++) {
  const obj = Object.create(i % 2 ? null : Object.prototype);
  const length = rand() % 24;
  for (let j = 0; j < length; j++) {
    Object.defineProperty(obj, keys[rand() % keys.length], {
      value: values[rand() % values.length],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  check(obj, [
    0,
    -0,
    NaN,
    Infinity,
    1,
    2,
    '1',
    'red',
    null,
    undefined,
    values[rand() % values.length],
    keys[rand() % keys.length],
  ]);
}
console.log(JSON.stringify({ cases: count, parses, sha256: hash.digest('hex') }));
