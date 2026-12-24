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
const example = local('examples/v4-css/');
const playwright = [
  join(example, 'node_modules', 'playwright-core'),
  local('target/toolchains/css/node_modules/playwright-core'),
  local('target/qa-web/node_modules/playwright-core'),
].find((dir) => existsSync(join(dir, 'package.json')));
const chrome = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find((path) => path && existsSync(path));

function check(title, body) {
  test(
    title,
    {
      skip:
        playwright && chrome ? false : 'Requires playwright-core and a local Chrome or Chromium browser',
    },
    body,
  );
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'fa css ')),
    dir = join(root, 'results');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  cpSync(example, dir, { recursive: true, filter: (file) => !file.endsWith('node_modules') });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(
    playwright,
    join(dir, 'node_modules', 'playwright-core'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  return { root, dir };
}

function measure(dir, payload, ...flags) {
  const run = spawnSync(process.execPath, ['check.mjs', ...flags], {
    cwd: dir,
    windowsHide: true,
    timeout: 60000,
    encoding: 'utf8',
    input: payload,
    env: { ...process.env, CHROME_PATH: chrome, FAST_ANYTHING_MODE: payload ? 'replay' : '' },
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  return run.stdout.trim();
}

const [target] = JSON.parse(readFileSync(join(example, 'fast-replay.json'), 'utf8')).targets;
test('CSS cases bracket the breakpoint and disable invalid synthetic viewports', () => {
  assert.equal(target.generate, false);
  assert.deepEqual(target.cases, [
    [1280, 800],
    [641, 900],
    [640, 900],
    [390, 844],
  ]);
  assert.equal(target.file, 'results.css');
  assert.match(readFileSync(join(example, target.file), 'utf8'), /^\.results\s*\{/);
});

check('real computed styles and card positions agree on repeat visits to each viewport', (t) => {
  const { dir } = fixture(t);
  assert.equal(measure(dir, undefined, '--test'), '');
  const cases = [...target.cases, ...target.cases.toReversed()];
  const rows = measure(dir, cases.map((args) => JSON.stringify(args) + '\n').join(''))
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.map((row) => row.after),
    cases,
  );
  assert.deepEqual(rows.slice(0, 4), rows.slice(4).toReversed());
  for (const { value } of rows) {
    assert.equal(value.display, 'grid');
    assert.equal(value.timeColor, 'rgb(17, 92, 82)');
    assert.equal(value.overflow, false);
  }
  assert.deepEqual(rows.map((row) => row.value.gap).slice(0, 4), ['20px', '20px', '12px', '12px']);
  assert.deepEqual(rows[0].value.cards, [
    [24, 24, 606, 96],
    [650, 24, 606, 96],
  ]);
  assert.deepEqual(rows[1].value.cards, [
    [24, 24, 286.5, 96],
    [330.5, 24, 286.5, 96],
  ]);
  assert.deepEqual(rows[2].value.cards, [
    [16, 16, 608, 80],
    [16, 108, 608, 80],
  ]);
  assert.deepEqual(rows[3].value.cards, [
    [16, 16, 358, 80],
    [16, 108, 358, 80],
  ]);
});

check('a desktop-equivalent CSS patch fails replay at the exact mobile breakpoint', async (t) => {
  const { root, dir } = fixture(t);
  for (const [key, value] of Object.entries({
    CHROME_PATH: chrome,
    FAST_ANYTHING_HOME: join(root, 'artifacts'),
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const engine = new Engine(dir);
  const scan = await engine.execute('scan', { calls: true, focus: 'results.css::results' });
  assert.equal(scan.scan.callReplay.adapter, 'driver');
  assert.equal(scan.scan.callReplay.provided, 4);
  assert.equal(scan.scan.callReplay.recorded, 0);
  assert.deepEqual(scan.scan.callReplay.target, { file: 'results.css', name: 'results', line: 1 });
  const draft = await engine.execute('prepare', { session: scan.session, mode: 'native' });
  const file = join(draft.workspace, target.file);
  const original = readFileSync(file, 'utf8');
  const changed = original.replace('max-width: 640px', 'max-width: 639px');
  assert.notEqual(changed, original);
  writeFileSync(file, changed);
  assert.equal(measure(draft.workspace), measure(dir));
  const result = await engine.execute('verify', {
    session: scan.session,
    attempt: draft.attempt.id,
    runs: 3,
  });
  assert.equal(result.attempt.result.status, 'rejected');
  assert.match(result.attempt.result.reason, /mismatch on return value for input 3/);
  assert.equal(result.attempt.result.timing, undefined);
  assert.equal(readFileSync(join(dir, target.file), 'utf8'), original);
});
