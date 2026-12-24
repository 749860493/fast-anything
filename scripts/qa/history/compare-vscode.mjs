// An independent functional comparison of the two exports in the source snapshot.
// No profiling, instrumentation or generated replay cases are used in this process.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = (dir) => import(pathToFileURL(join(dir, 'subject.ts')));
const [original, candidate] = await Promise.all(process.argv.slice(2).map(load));
const hash = createHash('sha256');
let count = 0;
function check(s) {
  const before = original.fixCarriageReturn(s);
  assert.equal(candidate.fixCarriageReturn(s), before);
  const old = original.fixCarriageReturn(original.fixBackspace(s));
  assert.equal(candidate.fixCarriageReturn(candidate.fixBackspace(s)), old);
  hash.update(JSON.stringify([s, before, old]) + '\n');
  count++;
}
function enumerate(s, depth) {
  check(s);
  if (depth > 0) for (const c of ['a', 'b', '\r', '\n', '\b']) enumerate(s + c, depth - 1);
}
enumerate('', 7);
for (const s of [
  'abc\r$xy',
  'one\ry\n$2',
  'x\u2028y\rA',
  '💻\r𝒳',
  'red\r\r\n',
  '漢字\rY\u2028a\rb',
  'a\u2029b\rc',
  '\r',
  '\r\r',
  'a\r\r\nb',
  'x\r\u0000',
  'abc\r🐘',
  '🐘\rX',
])
  check(s);
let seed = 2026;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
for (let i = 0; i < 4096; i++) {
  const rows = [];
  for (let n = random() % 13; n >= 0; n--) {
    const line = 'é'.repeat(random() % 32) + String(random());
    rows.push(random() % 3 ? line + '\r' + '💻'.repeat(random() % 16) + 'z' : line);
  }
  check(rows.join('\n'));
}
console.log(JSON.stringify({ cases: count, comparisons: count * 2, sha256: hash.digest('hex') }));
