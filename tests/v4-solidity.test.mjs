import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Engine } from '../dist/engine.js';

const local = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const example = local('examples/v4-solidity/');
const packages = ['solc', '@ethereumjs/evm'];
const modules = [join(example, 'node_modules'), local('target/toolchains/solidity/node_modules')].find(
  (dir) => packages.every((pkg) => existsSync(join(dir, pkg, 'package.json'))),
);
const check = (title, body) =>
  test(title, { skip: modules ? false : 'Requires solc and @ethereumjs/evm' }, body);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'fa solidity '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(root, 'tiles');
  cpSync(example, dir, { recursive: true, filter: (path) => !path.endsWith('node_modules') });
  mkdirSync(join(dir, 'node_modules', '@ethereumjs'), { recursive: true });
  for (const pkg of packages) {
    symlinkSync(
      join(modules, pkg),
      join(dir, 'node_modules', pkg),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }
  return { root, dir };
}

function run(dir, input, fail = false) {
  const result = spawnSync(process.execPath, ['check.mjs'], {
    cwd: dir,
    windowsHide: true,
    timeout: 60000,
    encoding: 'utf8',
    input,
    env: { ...process.env, FAST_ANYTHING_MODE: input ? 'replay' : '' },
  });
  assert.ifError(result.error);
  if (fail) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Expected two uint16 coordinates/);
    assert.equal(result.stdout, '');
  } else {
    assert.equal(result.status, 0, result.stderr.slice(-2000));
    assert.equal(result.stderr, '');
  }
  return result.stdout.trim();
}

test('the Solidity driver points to a pure function in the example', () => {
  const [target] = JSON.parse(readFileSync(join(example, 'fast-replay.json'), 'utf8')).targets;
  assert.equal(target.file, 'Tiles.sol');
  assert.equal(target.name, 'tileId');
  assert.deepEqual(target.parameters, ['uint', 'uint']);
  const declaration = readFileSync(join(example, target.file), 'utf8').split('\n')[target.line - 1];
  assert.match(
    declaration,
    /function tileId\(uint16 row, uint16 column\) external pure returns \(uint32\)/,
  );
});

check('offline runtime bytecode returns exact tile IDs and rejects invalid coordinates', (t) => {
  const { dir } = fixture(t);
  const pairs = [
    [1, 2],
    [2, 1],
    [0, 0],
    [65535, 65535],
    [1, 2],
  ];
  const payload = pairs.map((args) => JSON.stringify(args) + '\n').join('');
  const rows = run(dir, payload)
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.map((row) => row.after),
    pairs,
  );
  assert.deepEqual(
    rows.map((row) => row.value),
    [65538, 131073, 0, 4294967295, 65538],
  );
  for (const bad of [[-1, 0], [0, 65536], ['3', 1], [1.5, 0], [1]]) {
    run(dir, JSON.stringify(bad) + '\n', true);
  }
});

check('Solidity replay catches swapped coordinates despite an identical workload total', async (t) => {
  const { root, dir } = fixture(t);
  const old = process.env.FAST_ANYTHING_HOME;
  process.env.FAST_ANYTHING_HOME = join(root, 'artifacts');
  t.after(() => {
    if (old === undefined) delete process.env.FAST_ANYTHING_HOME;
    else process.env.FAST_ANYTHING_HOME = old;
  });
  const engine = new Engine(dir);
  const scan = await engine.execute('scan', { calls: true, focus: 'Tiles.sol::tileId' });
  assert.equal(scan.scan.callReplay.adapter, 'driver');
  assert.equal(scan.scan.callReplay.recorded, 4);
  assert.equal(scan.scan.callReplay.distinct, 4);
  const draft = await engine.execute('prepare', { session: scan.session, mode: 'native' });
  const file = join(draft.workspace, 'Tiles.sol');
  const original = readFileSync(file, 'utf8');
  const changed = original.replace(
    '(uint32(row) << 16) | uint32(column)',
    '(uint32(column) << 16) | uint32(row)',
  );
  assert.notEqual(changed, original);
  writeFileSync(file, changed);
  assert.equal(run(dir), '4295163906');
  assert.equal(run(draft.workspace), '4295163906');
  const result = await engine.execute('verify', {
    session: scan.session,
    attempt: draft.attempt.id,
    runs: 3,
  });
  assert.equal(result.attempt.result.status, 'rejected');
  assert.match(result.attempt.result.reason, /mismatch on return value for input 1/);
  assert.equal(result.attempt.result.timing, undefined);
  assert.equal(readFileSync(join(dir, 'Tiles.sol'), 'utf8'), original);
});
