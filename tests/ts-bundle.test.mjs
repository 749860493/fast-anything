import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, cpSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Engine } from '../dist/engine.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('two real source files form one patch and a wrong second function blocks it', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'two-step report '));
  process.env.FAST_ANYTHING_HOME = join(temp, 'home');
  const root = join(temp, 'project');
  cpSync(resolve('examples/ts-invoices'), root, { recursive: true });
  // The profiler samples every 2 ms. On a fast arm64 runner the filtering in the example takes
  // only a few samples' time, and a scan can miss allowedAccounts altogether. Search arrays four
  // times larger, so the second function is measured on any machine. Its calls keep the same shape.
  const workload = join(root, 'report.ts');
  const shipped = readFileSync(workload, 'utf8');
  const longer = shipped.replace('length: 5500', 'length: 11000').replace('length: 2900', 'length: 5800');
  assert.ok(longer.includes('length: 11000') && longer.includes('length: 5800'), 'the example changed');
  writeFileSync(workload, longer);
  t.after(() => rmSync(temp, { force: true, recursive: true, maxRetries: 5 }));
  const cli = resolve('dist/cli.js');
  const command = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, '--cwd', root, '--json', ...args], {
        encoding: 'utf8',
        windowsHide: true,
      }),
    );
  const contents = () => ['format.ts', 'filter.ts'].map((p) => readFileSync(join(root, p)));
  const original = contents();
  const e = new Engine(root);
  const scan = await e.execute('scan');
  const { session } = scan;
  const focus = 'format.ts::formatTotals',
    second = 'filter.ts::allowedAccounts';
  const opts = { session, focus, also: [second] };
  // The message shows what was measured: this depends on a live profile.
  assert.equal(scan.actions[0].args.bundle, true, JSON.stringify(scan).slice(0, 4000));
  const plan = command('plan', '--session', session, '--focus', focus, '--also', second);
  assert.equal(plan.plan.additional.length, 1);
  assert.equal(plan.actions[0].args.also[0], second);
  assert.deepEqual(plan.actions[0].argv.slice(-4), ['--also', second, '--limit', '1']);
  await assert.rejects(e.execute('plan', { ...opts, target: 'rust' }), /same-language/);
  await assert.rejects(e.execute('prepare', { ...opts, also: [focus] }), /only once/);
  await assert.rejects(e.execute('prepare', { ...opts, also: ['test.ts::fake'] }), /unique/);
  const completed = await e.execute('go', { session, bundle: true, runs: 5 });
  const attempt = completed.attempts[0];
  assert.deepEqual(attempt.paths, ['filter.ts', 'format.ts']);
  assert.ok(attempt.result.timing, attempt.result.reason);
  assert.equal(attempt.result.replay.targets.length, 2);
  const targets = attempt.result.replay.targets;
  assert.ok(targets.every((x) => x.counts.recorded > 0 && x.counts.generated > 0));
  assert.equal(
    targets.reduce((sum, t) => sum + t.counts.recorded, 0),
    attempt.result.replay.recorded,
  );
  assert.deepEqual(contents(), original);
  let winner = completed.winner;
  if (!winner && attempt.result.status === 'inconclusive')
    winner = (await e.execute('verify', { session, runs: 9, attempt: attempt.id })).winner;
  assert.ok(winner, JSON.stringify(attempt.result));
  const review = command('diff', '--session', session);
  assert.match(review.diff, /new Set/);
  assert.match(review.diff, /formatter \?\?=/);
  assert.equal(review.actions[0].effect, 'apply');
  const draftFile = join(e.vault.dir(session), winner, 'edit', 'filter.ts');
  const good = readFileSync(draftFile);
  appendFileSync(draftFile, '\n// new edit\n');
  const stale = await e.execute('diff', { session });
  assert.equal(stale.draftChanged, true);
  assert.equal(stale.outcome, 'needs-edit');
  assert.equal(stale.actions[0].command, 'verify');
  assert.equal(stale.diff, review.diff);
  writeFileSync(draftFile, good);
  const client = new Client({ name: 'invoices', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'mcp', '--cwd', root],
      env: process.env,
    }),
  );
  t.after(() => client.close());
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const applied = await call(review.actions[0].tool, review.actions[0].args);
  assert.equal(applied.outcome, 'applied');
  const next = applied.actions[0];
  assert.ok(contents().every((v, i) => !v.equals(original[i])));
  const clean = readFileSync(join(root, 'format.ts'));
  appendFileSync(join(root, 'format.ts'), '\n// user edit\n');
  const changed = contents();
  await assert.rejects(e.execute('undo', { session }), /overwrite changed/);
  assert.deepEqual(contents(), changed, 'do not undo the first file before preflighting all others');
  writeFileSync(join(root, 'format.ts'), clean);
  assert.equal((await call(next.tool, next.args)).outcome, 'undone');
  assert.deepEqual(contents(), original);
  const prepared = await call('fast_prepare', opts);
  const edit = prepared.workspace;
  assert.match(prepared.brief, /filter.ts::allowedAccounts/);
  assert.equal(prepared.outcome, 'needs-edit');
  const saved = join(e.vault.dir(session), winner, 'edit');
  for (const name of ['format.ts', 'filter.ts']) cpSync(join(saved, name), join(edit, name));
  const file = join(edit, 'filter.ts');
  const correct = readFileSync(file, 'utf8');
  // This plausible mistake is outside the unit-test examples but present in real calls.
  writeFileSync(file, correct.replace('filter(id =>', 'filter(id => id === 193 ||'));
  execFileSync(process.execPath, ['test.ts'], { cwd: edit, windowsHide: true });
  const rejection = await call('fast_verify', prepared.actions[0].args);
  assert.equal(rejection.attempt.result.status, 'rejected');
  assert.match(rejection.attempt.result.reason, /replay mismatch on filter.ts::allowedAccounts/);
  assert.equal(rejection.attempt.result.timing, undefined);
  assert.deepEqual(contents(), original);
});
