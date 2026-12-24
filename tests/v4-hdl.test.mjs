import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../dist/engine.js';

const root = mkdtempSync(join(tmpdir(), 'fa HDL replay '));
process.env.FAST_ANYTHING_HOME = join(root, 'artifacts');
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const available = (tool, flag) => spawnSync(tool, [flag], { timeout: 10000 }).status === 0;
const benches = [
  [
    'sv',
    available('iverilog', '-V') && available('vvp', '-V'),
    (s) => s.replace('assign total = ', 'assign total = (a + b > 509) ? 509 : '),
  ],
  [
    'vhd',
    available('ghdl', '--version'),
    (s) => s.replace('total <= a + b;', 'total <= 509 when a + b > 509 else a + b;'),
  ],
];
for (const [lang, enabled, change] of benches) {
  test(
    lang + ' simulation rejects one incorrect sum even when all carries agree',
    { skip: !enabled && (lang === 'sv' ? 'requires Icarus Verilog and vvp' : 'requires GHDL') },
    async () => {
      const dir = join(root, lang);
      cpSync(new URL('../examples/v4-hdl/', import.meta.url), dir, { recursive: true });
      const file = 'adder.' + lang;
      const source = readFileSync(join(dir, file), 'utf8');
      const focus = file + '::add_bytes';
      const args = ['check.mjs', lang];
      const invoke = (cwd, mode = '') =>
        execFileSync(process.execPath, args, {
          cwd,
          env: { ...process.env, FAST_ANYTHING_MODE: mode },
          encoding: 'utf8',
          timeout: 45000,
        }).trim();
      const recorded = (cwd) =>
        invoke(cwd, 'record')
          .split(/\r?\n/)
          .map((line) => JSON.parse(line));
      const baseline = recorded(dir);
      assert.deepEqual(
        baseline.map((r) => r.value),
        [0, 3, 255, 256, 256, 510],
      );
      for (const row of baseline) assert.deepEqual(row.args, row.after);
      const engine = new Engine(dir);
      const scan = await engine.execute('scan', { calls: true, focus, argv: [process.execPath, ...args] });
      assert.equal(scan.scan.callReplay.adapter, 'driver');
      assert.equal(scan.scan.callReplay.recorded, baseline.length);
      const draft = await engine.execute('prepare', { session: scan.session, mode: 'native', focus });
      writeFileSync(join(draft.workspace, file), change(source));
      assert.equal(invoke(draft.workspace), invoke(dir));
      const candidate = recorded(draft.workspace);
      assert.deepEqual(candidate, baseline.with(-1, { ...baseline.at(-1), value: 509 }));
      const checked = await engine.execute('verify', {
        session: scan.session,
        attempt: draft.attempt.id,
        runs: 3,
      });
      assert.equal(checked.attempt.result.status, 'rejected');
      assert.match(checked.attempt.result.reason, /mismatch on return value for input 6/);
      assert.equal(checked.attempt.result.timing, undefined);
      assert.equal(checked.winner, undefined);
      assert.equal(readFileSync(join(dir, file), 'utf8'), source);
    },
  );
}
