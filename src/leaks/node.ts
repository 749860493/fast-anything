// The coordinator writes this verbatim to a private probe.cjs. Project paths
// and workload arguments stay in the job file, never in the executable source.
export const nodeProbe: string = String.raw`
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { isProxy } = require('node:util/types');
const { setImmediate: turn } = require('node:timers/promises');
const { isMainThread } = require('node:worker_threads');
const dir = process.env.FAST_LEAK_DIR;
const direct = require.main === module;

// --require is inherited by Node workers and forks. Only the original process
// should handle requests or produce measurements.
if (!isMainThread || (!dir && !direct)) return;
delete process.env.FAST_LEAK_DIR;
if (!dir || !path.isAbsolute(dir)) process.exit(1);

function publish(file, record) {
  const output = path.join(dir, file);
  fs.writeFileSync(output + '.tmp', JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(output + '.tmp', output);
}

let finished = false;
function fail(error) {
  finished = true;
  try { publish('failed.json', { error }); } catch {}
  process.exit(1);
}

const root = fs.realpathSync.native(process.cwd());
const self = fs.realpathSync.native(__filename);
const limit = 256 * 1024 * 1024;
let ceiling = Infinity;
let initialSites;
let sampler;

function inProject(file) {
  const relative = path.relative(root, file).split(path.sep).join('/');
  return relative && !path.isAbsolute(relative) && !/[\x00-\x1f\\:]/.test(relative)
    && !/(^|\/)(\.\.|node_modules)(\/|$)/i.test(relative) ? relative : null;
}

function source(file) {
  try {
    if (file.startsWith('file:')) file = fileURLToPath(file);
    if (!path.isAbsolute(file) || !inProject(file)) return null;
    const real = fs.realpathSync.native(file);
    const relative = inProject(real);
    return relative && real !== self && fs.statSync(real).isFile() ? relative : null;
  } catch { return null; }
}

// selfSize counts the surviving samples, not all allocations since startup.
// Charge internal frames to the closest project caller. Never report arbitrary
// function names, URLs, source text or paths recovered from outside the project.
function liveSites({ head }) {
  const files = new Map();
  const totals = new Map();
  function visit(node, site) {
    const { url, lineNumber } = node.callFrame;
    if (url && !url.startsWith('node:')) {
      if (!files.has(url)) files.set(url, source(url));
      const file = files.get(url);
      site = null;
      if (file && Number.isSafeInteger(lineNumber) && lineNumber >= 0) {
        const line = lineNumber + 1;
        const key = file + ':' + line;
        if (!totals.has(key)) totals.set(key, { file, line, bytes: 0 });
        site = totals.get(key);
      }
    }
    if (site && node.selfSize > 0) site.bytes += node.selfSize;
    for (const child of node.children) visit(child, site);
  }
  visit(head, null);
  return totals;
}

async function collect() {
  await turn();
  global.gc();
  await turn();
  global.gc();
  const { heapUsed, external, rss } = process.memoryUsage();
  const bytes = heapUsed + external;
  if (bytes > ceiling) fail('probe');
  return { bytes, rss };
}

async function checkpoint(seq, final) {
  const first = !initialSites;
  if (first) {
    await collect();
    initialSites = liveSites((await sampler.post('HeapProfiler.getSamplingProfile')).profile);
  }
  // Measure the initial heap with only the small project totals retained.
  const { bytes, rss } = await collect();
  if (first) ceiling = bytes + limit;
  let sites = [];
  if (final) {
    const current = liveSites((await sampler.post('HeapProfiler.stopSampling')).profile);
    sampler.disconnect();
    for (const [key, site] of current) {
      site.bytes -= initialSites.get(key)?.bytes ?? 0;
      if (site.bytes > 0) sites.push(site);
    }
    sites = sites.sort((a, b) => b.bytes - a.bytes).slice(0, 8);
  }
  publish('reply-' + seq + '.json', { seq, bytes, rss, sites });
}

function serve() {
  let next = 0;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    const request = path.join(dir, 'request-' + next + '.json');
    let message;
    try {
      if (!fs.existsSync(request) || fs.statSync(request).size > 1024) return;
      message = JSON.parse(fs.readFileSync(request, 'utf8'));
    } catch { return; }
    const { seq, final } = message ?? {};
    if (seq !== next || typeof final !== 'boolean') return;
    busy = true;
    next++;
    if (final) clearInterval(timer);
    try { await checkpoint(seq, final); } catch { fail('probe'); }
    busy = false;
  }, 30);
  timer.unref();
}

// Retain only one SHA-256 digest per input. Bound both the traversal and the
// encoded size, and refuse lossy JSON conversions such as Map -> {}.
function digest(value) {
  if (value === undefined) return 'void';
  let remaining = 1024 * 1024;
  let nodes = 100000;
  function check(item, depth) {
    if (--nodes < 0 || depth > 64 || remaining < 0) throw 0;
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return;
    if (typeof item === 'string') {
      remaining -= item.length;
      return;
    }
    if (typeof item !== 'object' || isProxy(item) || 'toJSON' in item) throw 0;
    const array = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    if (array ? item.length > nodes : proto !== null && proto !== Object.prototype) throw 0;
    const keys = Object.keys(item);
    if (keys.length > nodes || Reflect.ownKeys(item).length !== keys.length + Number(array)) throw 0;
    if (array && (keys.length !== item.length || keys.some((k, i) => k !== String(i)))) throw 0;
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (!('value' in field)) throw 0;
      remaining -= key.length;
      check(field.value, depth + 1);
    }
  }
  check(value, 0);
  if (remaining < 0) throw 0;
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 1024 * 1024) throw 0;
  return createHash('sha256').update(json).digest('hex');
}

async function loadBatch() {
  const job = path.join(dir, 'job.json');
  if (fs.statSync(job).size > 136 * 1024) throw 0;
  const { file, name, inputs, iterations } = JSON.parse(fs.readFileSync(job, 'utf8'), (_, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw 0;
    return v;
  });
  if (typeof file !== 'string' || path.isAbsolute(file) || /:|(^|[\\/])\.\.([\\/]|$)/.test(file)
      || !/\.[cm]?[jt]s$/.test(file) || typeof name !== 'string' || !/^[a-zA-Z_$][\w$]*$/.test(name)
      || !Array.isArray(inputs) || !inputs.length || inputs.length > 16
      || !inputs.every(args => Array.isArray(args) && args.length <= 32)
      || new Set(inputs.map(args => JSON.stringify(args))).size !== inputs.length
      || Buffer.byteLength(JSON.stringify(inputs)) > 128 * 1024
      || !Number.isInteger(iterations) || iterations < 1 || iterations * inputs.length > 1000) throw 0;
  const relative = source(path.resolve(root, file));
  if (!relative) throw 0;
  const exports = await import(pathToFileURL(path.resolve(root, relative)).href);
  let fn = Object.hasOwn(exports, name) ? exports[name] : undefined;
  if (typeof fn !== 'function' && Object.hasOwn(exports, 'module.exports')) {
    const cjs = exports.default;
    if (typeof cjs === 'function' && cjs.name === name) fn = cjs;
    else if (cjs && Object.hasOwn(cjs, name)) fn = cjs[name];
  }
  if (typeof fn !== 'function') throw 0;

  const expected = [];
  return async (final) => {
    for (let i = 0; i < iterations; i++) {
      for (const [index, args] of inputs.entries()) {
        const result = digest(await fn(...structuredClone(args)));
        expected[index] ??= result;
        if (result !== expected[index]) fail('unstable');
        const { heapUsed, external } = process.memoryUsage();
        if (heapUsed + external > ceiling) await collect();
      }
    }
    if(final) publish('results.json',expected);
  };
}

async function start() {
  if (typeof global.gc !== 'function') fail('probe');
  const { Session } = require('node:inspector/promises');
  sampler = new Session();
  sampler.connect();
  await sampler.post('HeapProfiler.startSampling', { samplingInterval: 16384 });
  if (!direct) return serve();

  process.once('uncaughtException', () => fail('target'));
  // A target may call process.exit(0) or leave a pending promise with no
  // handles keeping the event loop alive. Neither is a completed run.
  process.once('exit', () => {
    if (!finished) {
      process.exitCode = 1;
      try { publish('failed.json', { error: 'target' }); } catch {}
    }
  });
  const batch = await loadBatch().catch(() => fail('target'));
  const { heapUsed, external } = process.memoryUsage();
  ceiling = heapUsed + external + limit;
  for (let seq = 0; seq <= 10; seq++) {
    await batch(seq === 10).catch(() => fail('target'));
    await checkpoint(seq, seq === 10);
  }
  finished = true;
  process.exit(0);
}

start().catch(() => fail('probe'));
`;
