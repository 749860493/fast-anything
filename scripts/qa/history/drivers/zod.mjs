// Load the V4 runtime compiled from the upstream TypeScript, one module per input.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { setImmediate } from 'node:timers/promises';
const z = await import('./runtime/index.js');
const schema = z.string();
const mode = process.argv[2];
if (mode === 'test') {
  assert.deepEqual(schema.safeParse('abc'), { success: true, data: 'abc' });
  for (const input of [{ n: 1 }, undefined, null, 2, ['x'], false]) {
    const result = schema.safeParse(input);
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].code, 'invalid_type');
    assert.equal(result.error, result.error);
    assert.deepEqual(result.error.issues[0].path, []);
    assert.equal(Object.hasOwn(result.error.issues[0], 'input'), false);
  }
} else if (mode === 'retain' || mode === 'weak') {
  const count = 768;
  const kept = [];
  const refs = [];
  const digest = createHash('sha256');
  function parse(i) {
    const input = { i, samples: new Array(16384).fill(i) };
    if (mode === 'weak') refs.push(new WeakRef(input));
    const result = schema.safeParse(input);
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].code, 'invalid_type');
    digest.update(JSON.stringify(result.error.issues));
    kept.push(result);
  }
  for (let i = 0; i < count; i++) {
    parse(i);
    if ((i + 1) % 96 === 0) {
      await setImmediate();
      global.gc();
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    await setImmediate();
    global.gc();
  }
  const alive = refs.filter((r) => r.deref() !== undefined).length;
  for (const r of kept) assert.equal(r.error.issues.length, 1);
  console.log(
    JSON.stringify({
      retainedResults: kept.length,
      sha256: digest.digest('hex'),
      ...(mode === 'weak' ? { alive, total: refs.length } : {}),
    }),
  );
} else {
  assert.ok(['flag', 'details'].includes(mode));
  const iterations = 320000;
  let rejected = 0,
    issues = 0;
  for (let i = 0; i < iterations; i++) {
    const result = schema.safeParse(i);
    rejected += Number(!result.success);
    if (mode === 'details') issues += Number(result.error.issues[0].code === 'invalid_type');
  }
  assert.equal(rejected, iterations);
  assert.equal(issues, mode === 'details' ? iterations : 0);
  console.log(JSON.stringify({ rejected, issues }));
}
