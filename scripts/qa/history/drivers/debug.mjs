import assert from 'node:assert/strict';
import { registerHooks, createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
for (const key of Object.keys(process.env)) if (/^DEBUG(?:_|$)/i.test(key)) delete process.env[key];
registerHooks({
  resolve(id, context, next) {
    if (id === 'ms') return { shortCircuit: true, url: new URL('./ms.cjs', import.meta.url).href };
    // This optional display helper is absent in both snapshots.
    if (id === 'supports-color')
      throw Object.assign(new Error('Optional dependency omitted'), { code: 'MODULE_NOT_FOUND' });
    return next(id, context);
  },
});
const debug = createRequire(import.meta.url)('./runtime/node.js');
const mode = process.argv[2];
if (mode === 'test') {
  const ns = 'study:orders';
  assert.equal(debug(ns).enabled, false);
  debug.enable('study:*');
  assert.equal(debug(ns).enabled, true);
  assert.equal(debug('other:orders').enabled, false);
  debug.disable();
  assert.equal(debug(ns).enabled, false);
} else if (mode === 'semantics') {
  const old = debug('study:orders');
  debug.enable('study:*');
  console.log(JSON.stringify({ enabled: old.enabled }));
} else {
  const count = mode === 'weak' ? 4096 : 100000;
  const refs = [];
  function make() {
    const log = debug('study:orders');
    if (mode === 'weak') refs.push(new WeakRef(log));
    log('dispatch');
    return Number(!log.enabled && log.namespace === 'study:orders');
  }
  let disabled = 0;
  for (let i = 1; i <= count; i++) {
    disabled += make();
    if (i % 10000 === 0) global.gc();
  }
  for (let pass = 0; pass < 3; pass++) {
    await setImmediate();
    global.gc();
  }
  const alive = refs.filter((r) => r.deref() !== undefined).length;
  assert.equal(disabled, count);
  console.log(JSON.stringify({ disabled, ...(mode === 'weak' ? { alive, total: refs.length } : {}) }));
}
