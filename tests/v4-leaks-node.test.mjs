import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { nodeProbe } from '../dist/leaks/node.js';

const base = fileURLToPath(new URL('../target/node-leaks/', import.meta.url));
const MiB = 1024 * 1024;
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

function fixture(t) {
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'probe è '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const probe = join(dir, 'probe.cjs');
  writeFileSync(probe, nodeProbe);
  const cwd = join(dir, 'project');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  const options = { cwd, env: { ...process.env, FAST_LEAK_DIR: dir }, windowsHide: true };

  function run(job, failure, gc = true) {
    for (const file of readdirSync(dir)) {
      if (/^(failed|reply-\d+)\.json$/.test(file)) rmSync(join(dir, file));
    }
    writeFileSync(join(dir, 'job.json'), typeof job === 'string' ? job : JSON.stringify(job));
    const result = spawnSync(process.execPath, gc ? ['--expose-gc', probe] : [probe], {
      ...options,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.equal(result.status, failure ? 1 : 0);
    assert.ok(!readdirSync(dir).some((f) => f.endsWith('.tmp')));
    if (failure) {
      assert.deepEqual(read(join(dir, 'failed.json')), { error: failure });
      assert.equal(existsSync(join(dir, 'reply-10.json')), false);
      return;
    }
    assert.equal(existsSync(join(dir, 'failed.json')), false);
    return Array.from({ length: 11 }, (_, i) => checkpoint(i, i === 10));
  }

  function checkpoint(seq, final) {
    const data = read(join(dir, 'reply-' + seq + '.json'));
    assert.deepEqual(Object.keys(data).sort(), ['bytes', 'rss', 'seq', 'sites']);
    assert.equal(data.seq, seq);
    assert.ok(Number.isSafeInteger(data.bytes) && data.bytes > 0);
    assert.ok(data.rss === null || (Number.isSafeInteger(data.rss) && data.rss > 0));
    assert.ok(Array.isArray(data.sites) && data.sites.length <= 8);
    if (!final) assert.deepEqual(data.sites, []);
    let previous = Infinity;
    for (const { file, line, bytes } of data.sites) {
      assert.match(file, /^src\/[\w-]+\.[cm]?[jt]s$/);
      assert.ok(existsSync(join(cwd, file)));
      assert.ok(Number.isSafeInteger(line) && line > 0);
      assert.ok(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= previous);
      previous = bytes;
    }
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE|node_modules/);
    return data;
  }

  return { dir, probe, options, cwd, run, checkpoint };
}

test('Node samples surviving project allocations, awaits results and clones each input', (t) => {
  const { cwd, run } = fixture(t);
  const file = 'src/store.mjs';
  writeFileSync(
    join(cwd, file),
    `const keep = [];
export async function collect(input) {
  await new Promise(resolve => setImmediate(resolve));
  keep.push(new Array(65536).fill(42));
  return { value: input.labels.pop() };
}
setInterval(() => {}, 60000);`,
  );
  const inputs = [[{ labels: ['PRIVATE first'] }], [{ labels: ['PRIVATE second'] }]];
  const rows = run({ file, name: 'collect', inputs, iterations: 2 });
  const end = rows[10];
  assert.ok(end.bytes - rows[0].bytes > 14 * MiB);
  assert.ok(end.sites.some((site) => site.file === file && site.line === 2 && site.bytes > 10 * MiB));
});

test('native TypeScript cache filled during warm-up stays bounded', (t) => {
  const { cwd, run } = fixture(t);
  const file = 'src/cache.ts';
  writeFileSync(
    join(cwd, file),
    `const cache = new Map<string, number[]>();
export default function lookup(key: string): void {
  if (!cache.has(key)) cache.set(key, new Array(262144).fill(1));
}`,
  );
  const rows = run({ file, name: 'default', inputs: [['first'], ['second']], iterations: 3 });
  assert.ok(rows[10].bytes - rows[0].bytes < 2 * MiB);
  assert.ok(!rows[10].sites.some((site) => site.bytes > MiB));
});

test('CommonJS returns must match on every call, even within the same batch', (t) => {
  const { cwd, run } = fixture(t);
  const file = 'src/output.cjs';
  const job = { file, name: 'next', inputs: [['PRIVATE']], iterations: 2 };
  writeFileSync(join(cwd, file), 'module.exports = function next(s) { return s; };');
  run(job);
  writeFileSync(
    join(cwd, file),
    `let n = 0;
module.exports = async function next(s) { return s + (++n % 2); };`,
  );
  run(job, 'unstable');
  writeFileSync(
    join(cwd, file),
    `let n = 0;
exports.next = s => n++ < 10 ? s : 'different';`,
  );
  run(job, 'unstable');
  for (const expression of [
    'new Map()',
    'Object.defineProperty({}, "hidden", {value: s})',
    'NaN',
    '1n',
    '["PRIVATE", undefined]',
    's.repeat(200000)',
    'Promise.reject(Error(s))',
    'process.exit(0)',
  ]) {
    writeFileSync(join(cwd, file), 'exports.next = s => ' + expression + ';');
    run(job, 'target');
  }
});

test('invalid jobs and missing GC fail without echoing inputs or loading an outside module', (t) => {
  const { cwd, dir, run } = fixture(t);
  const outside = join(dir, 'other');
  mkdirSync(outside);
  writeFileSync(join(outside, 'outside.cjs'), "require('node:fs').writeFileSync('escaped','')", 'utf8');
  symlinkSync(outside, join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const job = { file: 'src/ok.cjs', name: 'ok', inputs: [[1]], iterations: 1 };
  writeFileSync(join(cwd, job.file), 'exports.ok = x => x;');
  run(job, 'probe', false);
  run('{"PRIVATE":', 'target');
  for (const bad of [
    { file: '../other/outside.cjs' },
    { file: 'linked/outside.cjs' },
    { file: join(cwd, job.file) },
    { name: 'PRIVATE' },
    { inputs: [] },
    { inputs: [1] },
    { inputs: [[1], [1]] },
    { inputs: [[...Array(33)]] },
    { inputs: [['x'.repeat(131072)]] },
    { iterations: 0 },
    { inputs: [[1], [2]], iterations: 501 },
  ])
    run({ ...job, ...bad }, 'target');
  assert.equal(existsSync(join(cwd, 'escaped')), false);
});

test(
  'preloaded service responds atomically once per sequence and accounts for external bytes',
  { timeout: 20000 },
  async (t) => {
    const { dir, probe, options, cwd, checkpoint } = fixture(t);
    const server = 'src/server.cjs';
    mkdirSync(join(cwd, 'node_modules'));
    const dependency = 'const keep = []; module.exports = () => keep.push(new Array(262144).fill(2));';
    writeFileSync(join(cwd, 'node_modules', 'other.cjs'), dependency);
    writeFileSync(join(dir, 'outside.cjs'), dependency);
    writeFileSync(
      join(cwd, server),
      `const keep = [];
process.on('message', n => {
  if (!n) return process.disconnect();
  keep.push(Buffer.alloc(n), new Array(131072).fill(1));
  require('../node_modules/other.cjs')();
  require('../../outside.cjs')();
  process.send('ok');
});
process.send(require('node:inspector').url() ? 'listening' : 'ready');`,
    );
    const child = spawn(process.execPath, ['--expose-gc', '--require', probe, server], {
      ...options,
      timeout: 15000,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const closed = once(child, 'close');
    try {
      assert.equal((await once(child, 'message'))[0], 'ready');
      const request = join(dir, 'request-0.json');
      async function send(seq, final) {
        const request = join(dir, 'request-' + seq + '.json');
        writeFileSync(request + '.tmp', JSON.stringify({ seq, final }));
        renameSync(request + '.tmp', request);
        const file = join(dir, 'reply-' + seq + '.json');
        for (let i = 0; i < 200 && !existsSync(file); i++) {
          assert.equal(child.exitCode, null);
          await delay(20);
        }
        const result = checkpoint(seq, final);
        rmSync(file);
        return result;
      }
      writeFileSync(request, JSON.stringify({ seq: 0, final: 'no' }));
      await delay(120);
      assert.equal(existsSync(join(dir, 'reply-0.json')), false);
      rmSync(request);
      const start = await send(0, false);
      await delay(120);
      assert.equal(existsSync(join(dir, 'reply-0.json')), false);
      const ready = once(child, 'message');
      child.send(8 * MiB);
      await ready;
      const end = await send(1, true);
      assert.ok(end.bytes - start.bytes > 10 * MiB);
      assert.ok(end.sites.some((site) => site.file === server));
      child.send(0);
      assert.deepEqual(await closed, [0, null]);
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
  },
);
