import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const available = spawnSync('mojo', ['--version'], { timeout: 10000, windowsHide: true }).status === 0;
test(
  'Mojo replay catches Base64 padding lost on a generated one-byte input',
  { skip: !available && 'requires the Mojo compiler on PATH' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'fa mojo '));
    const home = process.env.FAST_ANYTHING_HOME;
    process.env.FAST_ANYTHING_HOME = join(root, 'state');
    t.after(() => {
      if (home === undefined) delete process.env.FAST_ANYTHING_HOME;
      else process.env.FAST_ANYTHING_HOME = home;
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const { Engine } = await import('../dist/engine.js');
    const dir = join(root, 'encoder');
    cpSync(new URL('../examples/v4-mojo/', import.meta.url), dir, { recursive: true });
    const file = 'length.mojo';
    const source = readFileSync(join(dir, file), 'utf8');
    const inputs = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'));
    const binary = join(root, 'original');
    execFileSync('mojo', ['build', file, '-o', binary], { cwd: dir, timeout: 120000 });
    for (const input of [...inputs, 'f', 'x'.repeat(4097)]) {
      const expected = Buffer.from(input).toString('base64').length;
      assert.equal(
        execFileSync(binary, [], { input, encoding: 'utf8', timeout: 10000 }).trim(),
        String(expected),
      );
    }

    const engine = new Engine(dir);
    const scan = await engine.execute('scan', {
      inputs: 'cases.json',
      focus: file,
      argv: ['./length'],
    });
    assert.equal(scan.scan.callReplay.adapter, 'command');
    assert.equal(scan.scan.callReplay.provided, 4);
    const session = scan.session;
    const draft = await engine.execute('prepare', { session, mode: 'native' });
    const wrong = source.replace('byte_count + 2', 'byte_count + 1');
    assert.notEqual(wrong, source);
    writeFileSync(join(draft.workspace, file), wrong);
    const check = await engine.execute('verify', { session, attempt: draft.attempt.id, runs: 3 });
    assert.equal(check.attempt.result.status, 'rejected');
    assert.match(check.attempt.result.reason, /mismatch on stdout for input 5/);
    assert.equal(check.attempt.result.timing, undefined);
    assert.equal(check.winner, undefined);
    assert.equal(readFileSync(join(dir, file), 'utf8'), source);
  },
);
