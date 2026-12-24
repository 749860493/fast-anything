import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('dist/cli.js');
const fa = (cwd, home, args) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, FAST_ANYTHING_HOME: home, NO_COLOR: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
  });
const git = (cwd, ...args) =>
  spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
// Session folders of this project (the store keeps one folder per project).
function sessions(home) {
  const [store] = readdirSync(join(home, 'v4')).filter((name) => /^[a-f0-9]{16}$/.test(name));
  return readdirSync(join(home, 'v4', store)).filter((name) => /^[a-z0-9]+-[a-f0-9]{10}$/.test(name));
}

test('a scan whose workload fails leaves no private copy of the project behind', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fa failed scan ')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(dir, 'project');
  const home = join(dir, 'outside');
  mkdirSync(project);
  writeFileSync(join(project, 'a.mjs'), 'console.log(1);\n');
  git(project, 'init', '-q');
  git(project, 'add', '-A');
  git(project, 'commit', '-qm', 'init');
  const failed = fa(project, home, ['scan', '--json', '--', process.execPath, '-e', 'process.exit(3)']);
  assert.equal(failed.status, 1, failed.stdout);
  assert.deepEqual(sessions(home), [], 'no folder for the failed scan');
  const ok = fa(project, home, ['scan', '--json', '--', process.execPath, 'a.mjs']);
  assert.equal(ok.status, 0, ok.stdout);
  assert.deepEqual(sessions(home), [JSON.parse(ok.stdout).session]);
});
