import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  existsSync,
  cpSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Engine } from '../dist/engine.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = resolve('dist/cli.js');
const temp = mkdtempSync(join(tmpdir(), 'fast-anything trials-'));
process.env.FAST_ANYTHING_HOME = join(temp, 'state');
test.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }));
const fixture = (name, source) => {
  const root = join(temp, name);
  cpSync(resolve('examples', source), root, { recursive: true });
  return root;
};
test('Python candidate survives held-out replay, CLI review, drift refusal, application and undo', async (t) => {
  const root = fixture('python è', 'python'),
    file = join(root, 'catalog.py');
  const initial = readFileSync(file, 'utf8');
  const engine = new Engine(root);
  const result = await engine.execute('go', { mode: 'native', runs: 3, strategy: 'algorithm' });
  const session = result.session;
  const win = result.attempts.find((a) => a.id === result.winner);
  assert.ok(win, JSON.stringify(result.attempts));
  assert.ok(win.result.replay.heldOut > 0);
  assert.ok(win.result.replay.generated > 0);
  assert.equal(win.result.timing.samples.control.length, 3);
  assert.equal(readFileSync(file, 'utf8'), initial);
  const diff = JSON.parse(
    execFileSync(process.execPath, [cli, 'diff', '--json', '--session', session, '--cwd', root], {
      encoding: 'utf8',
    }),
  );
  assert.match(diff.diff, /dict.fromkeys/);
  appendFileSync(file, '\n# later\n');
  await assert.rejects(engine.execute('apply', { session }), /changed/);
  writeFileSync(file, initial);
  await engine.execute('apply', { session });
  const applied = readFileSync(file, 'utf8');
  assert.notEqual(applied, initial);
  execFileSync('python', ['check.py'], { cwd: root });
  appendFileSync(file, '\n# later\n');
  await assert.rejects(engine.execute('undo', { session }), /overwrite/);
  writeFileSync(file, applied);
  await engine.execute('undo', { session });
  assert.equal(readFileSync(file, 'utf8'), initial);
  const client = new Client({ name: 'trial', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'mcp', '--cwd', root],
      env: process.env,
    }),
  );
  const status = await client.callTool({ name: 'fast_status', arguments: { session } });
  assert.equal(status.structuredContent.winner, win.id);
  const prepared = await client.callTool({
    name: 'fast_prepare',
    arguments: { session, mode: 'native', strategy: 'algorithm' },
  });
  const { workspace, attempt } = prepared.structuredContent;
  assert.equal(attempt.implementation, 'custom');
  writeFileSync(join(workspace, 'check.py'), '');
  appendFileSync(join(workspace, 'catalog.py'), '\n# changed\n');
  const rejected = await engine.execute('verify', { session, attempt: attempt.id });
  assert.match(rejected.attempt.result.reason, /scope/);
});
test('a wrong result fails on replay, a cosmetic edit cannot clear an extreme gain threshold', async () => {
  const root = fixture('wrong', 'kernel');
  const e = new Engine(root);
  const { session } = await e.execute('scan', { argv: ['python', 'main.py'] });
  const { attempt, workspace } = await e.execute('prepare', {
    session,
    mode: 'native',
    strategy: 'algorithm',
  });
  const file = join(workspace, 'kernel.py');
  const orig = readFileSync(file, 'utf8');
  writeFileSync(file, orig.replace('return total', 'return total + (1 if n == 1000000 else 0)'));
  const bad = await e.execute('verify', { session, attempt: attempt.id, runs: 3 });
  assert.equal(bad.attempt.result.status, 'rejected');
  assert.match(bad.attempt.result.reason, /replay mismatch/);
  await assert.rejects(e.execute('apply', { session }), /winning/);
  writeFileSync(file, orig + '\n# no speedup\n');
  const same = await e.execute('verify', { session, attempt: attempt.id, runs: 3, gain: 0.99 });
  assert.ok(same.attempt.result.timing, same.attempt.result.reason);
  assert.notEqual(same.attempt.result.status, 'keep');
  assert.equal(same.winner, undefined);
});
test('TypeScript compares SameValueZero membership with ordered output', async () => {
  const root = fixture('typescript', 'typescript'),
    e = new Engine(root);
  const trial = await e.execute('go', { mode: 'native', runs: 3, strategy: 'algorithm', focus: 'unique' });
  const a = trial.attempts[0];
  assert.ok(a.result.replay?.recorded > 0, JSON.stringify(a.result));
  assert.ok(a.result.timing?.speedup > 1, JSON.stringify(a.result));
  assert.ok(existsSync(trial.report));
  assert.match((await e.execute('diff', { session: trial.session, attempt: a.id })).diff, /new Set/);
});
