import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const available = spawnSync('cobc', ['--version'], { timeout: 10000 }).status === 0;
test(
  'GnuCOBOL replay catches transposed shipping fees despite the same invoice total',
  { skip: !available && 'requires GnuCOBOL (cobc)' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'fa cobol '));
    const home = process.env.FAST_ANYTHING_HOME;
    process.env.FAST_ANYTHING_HOME = join(root, 'state');
    t.after(() => {
      if (home === undefined) delete process.env.FAST_ANYTHING_HOME;
      else process.env.FAST_ANYTHING_HOME = home;
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const { Engine } = await import('../dist/engine.js');
    const dir = join(root, 'billing');
    cpSync(new URL('../examples/v4-cobol/', import.meta.url), dir, { recursive: true });
    const file = 'invoice.cob';
    const focus = file + '::price-order';
    const source = readFileSync(join(dir, file), 'utf8');
    const run = (cwd, mode = '') =>
      execFileSync(process.execPath, ['check.mjs'], {
        cwd,
        env: { ...process.env, FAST_ANYTHING_MODE: mode },
        encoding: 'utf8',
        timeout: 45000,
      }).trim();
    const charges = (cwd) =>
      run(cwd, 'record')
        .split(/\r?\n/)
        .map((line) => JSON.parse(line).value);
    assert.deepEqual(charges(dir), [1299, 8000, 1440, 4500]);
    const engine = new Engine(dir);
    const scan = await engine.execute('scan', {
      calls: true,
      focus,
      argv: [process.execPath, 'check.mjs'],
    });
    assert.equal(scan.scan.callReplay.adapter, 'driver');
    assert.equal(scan.scan.callReplay.recorded, 4);
    const session = scan.session;
    const draft = await engine.execute('prepare', { session, mode: 'native', focus });
    const swapped = source.replace(
      /when ([12]) add/g,
      (_, code) => 'when ' + (code === '1' ? 2 : 1) + ' add',
    );
    writeFileSync(join(draft.workspace, file), swapped);
    assert.deepEqual(charges(draft.workspace), [1299, 8400, 1040, 4500]);
    for (const cwd of [dir, draft.workspace]) assert.equal(run(cwd), 'Invoice total in cents 15239');
    const check = await engine.execute('verify', { session, attempt: draft.attempt.id, runs: 3 });
    assert.equal(check.attempt.result.status, 'rejected');
    assert.match(check.attempt.result.reason, /mismatch on return value for input 2/);
    assert.equal(check.attempt.result.timing, undefined);
    assert.equal(check.winner, undefined);
    assert.equal(readFileSync(join(dir, file), 'utf8'), source);
  },
);
