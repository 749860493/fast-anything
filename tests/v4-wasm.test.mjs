import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Engine } from '../dist/engine.js';

const example = fileURLToPath(new URL('../examples/v4-wasm/', import.meta.url));
const compiler = spawnSync('wat2wasm', ['--version'], { windowsHide: true, timeout: 10000 }).status === 0;
const check = (title, body) => test(title, { skip: compiler ? false : 'Requires WABT wat2wasm' }, body);

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'fa wasm '));
  const dir = join(root, 'signatures');
  cpSync(example, dir, { recursive: true, filter: (file) => !file.endsWith('.wasm') });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  return { root, dir };
}

check('WebAssembly driver runs the real module and rejects coercion of invalid i32 values', (t) => {
  const { dir } = project(t);
  const run = (cmd, argv, mode = '', input = '') =>
    spawnSync(cmd, argv, {
      cwd: dir,
      env: { ...process.env, FAST_ANYTHING_MODE: mode },
      input,
      windowsHide: true,
      timeout: 15000,
      encoding: 'utf8',
    });
  const build = run('wat2wasm', ['distance.wat', '-o', 'distance.wasm']);
  assert.equal(build.status, 0, build.stderr);
  const tests = run(process.execPath, ['check.mjs', '--test']);
  assert.equal(tests.status, 0, tests.stderr);
  const command = run(process.execPath, ['check.mjs']);
  assert.equal(command.status, 0, command.stderr);
  assert.equal(command.stdout.trim(), '14000000');
  const replay = run(process.execPath, ['check.mjs'], 'replay', '[0,0]\n[-2147483648,2147483647]\n');
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(
    replay.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [
      { value: 0, after: [0, 0] },
      { value: 32, after: [-2147483648, 2147483647] },
    ],
  );
  for (const bad of [[2147483648, 0], [-2147483649, 0], [1.5, 2], ['2', 3], [1]]) {
    const invalid = run(process.execPath, ['check.mjs'], 'replay', JSON.stringify(bad) + '\n');
    assert.notEqual(invalid.status, 0);
    assert.equal(invalid.stdout, '');
  }
});

check('rebuilding WAT catches a candidate that agrees with all recorded signature pairs', async (t) => {
  const { root, dir } = project(t);
  const old = process.env.FAST_ANYTHING_HOME;
  process.env.FAST_ANYTHING_HOME = join(root, 'artifacts');
  t.after(() => {
    if (old === undefined) delete process.env.FAST_ANYTHING_HOME;
    else process.env.FAST_ANYTHING_HOME = old;
  });
  const engine = new Engine(dir);
  const scan = await engine.execute('scan', { calls: true });
  assert.equal(scan.scan.callReplay.adapter, 'driver');
  assert.equal(scan.scan.callReplay.recorded, 4);
  assert.equal(scan.scan.callReplay.distinct, 4);
  assert.deepEqual(scan.scan.callReplay.target, { file: 'distance.wat', line: 2, name: 'distance' });
  const draft = await engine.execute('prepare', { session: scan.session, mode: 'native' });
  const file = join(draft.workspace, 'distance.wat');
  // XOR equals OR for disjoint bit sets. A generated pair such as (6,3)
  // has an overlapping bit and separates these implementations.
  writeFileSync(file, readFileSync(file, 'utf8').replace('i32.xor', 'i32.or'));
  const check = await engine.execute('verify', {
    session: scan.session,
    attempt: draft.attempt.id,
    runs: 3,
  });
  assert.equal(check.attempt.result.status, 'rejected');
  assert.match(check.attempt.result.reason, /mismatch on return value/);
  assert.equal(check.attempt.result.timing, undefined);
  assert.equal(existsSync(join(dir, 'distance.wasm')), false);
  assert.match(readFileSync(join(dir, 'distance.wat'), 'utf8'), /i32\.xor/);
});
