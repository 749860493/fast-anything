import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('dist/cli.js');
function fa(cwd, args, home) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, FAST_ANYTHING_HOME: home, NO_COLOR: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
}

test('doctor and languages work from a folder that contains the session folder; storing commands explain it', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fa holder ')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(dir, 'sessions');
  mkdirSync(home);
  writeFileSync(join(dir, 'app.mjs'), 'console.log(1)\n');
  for (const args of [['doctor', '--json'], ['languages', '--json'], ['languages', '--language', 'python']]) {
    const run = fa(dir, args, home);
    assert.equal(run.status, 0, args.join(' ') + '\n' + run.stdout + run.stderr);
    if (args.includes('--json')) assert.equal(JSON.parse(run.stdout).schema, 1);
  }
  // Storing a session inside the project would copy the sessions into every snapshot.
  const scan = fa(dir, ['scan', '--json', '--', process.execPath, 'app.mjs'], home);
  assert.notEqual(scan.status, 0);
  const failure = JSON.parse(scan.stdout);
  assert.match(failure.error.message, /FAST_ANYTHING_HOME/);
  assert.match(failure.error.message, /inside the project/);
});

test('the hint after a bad option names the command that was run', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fa hint ')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(dir, 'outside');
  const project = join(dir, 'project');
  mkdirSync(project);
  const hintFor = (args) => {
    const run = fa(project, args, home);
    assert.equal(run.status, 1, args.join(' '));
    return JSON.parse(run.stdout).hint;
  };
  assert.equal(hintFor(['size', '--max-bytes', 'abc', '--json']), 'Use fast-anything size --help for examples.');
  assert.equal(hintFor(['--json', 'status', '--runs', 'x']), 'Use fast-anything status --help for examples.');
  assert.equal(hintFor(['--json', 'scan', '--bogus']), 'Use fast-anything scan --help for examples.');
  // No command, or one that does not exist: point at the list of commands.
  assert.equal(hintFor(['--json', 'frobnicate']), 'Use fast-anything --help for the list of commands.');
  assert.equal(hintFor(['--json', 'help', 'frobnicate']), 'Use fast-anything --help for the list of commands.');
});

test('an unknown session ID is reported as such, without a file system error', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fa sessions ')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(dir, 'project');
  mkdirSync(project);
  const run = fa(project, ['status', '--json', '--session', 'zzz-nope'], join(dir, 'outside'));
  assert.equal(run.status, 1);
  const failure = JSON.parse(run.stdout);
  assert.equal(failure.code, 'session_missing');
  assert.match(failure.error.message, /^No session zzz-nope in this project/);
  assert.doesNotMatch(failure.error.message, /ENOENT/);
});
