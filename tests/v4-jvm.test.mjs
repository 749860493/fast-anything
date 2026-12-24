import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Engine } from '../dist/engine.js';

const example = fileURLToPath(new URL('../examples/v4-jvm/', import.meta.url));
const jar = process.env.JASMIN_JAR;
const ready =
  !!jar &&
  isAbsolute(jar) &&
  existsSync(jar) &&
  ['java', 'javac'].every(
    (tool) => spawnSync(tool, ['-version'], { timeout: 10000, windowsHide: true }).status === 0,
  );
test(
  'Jasmin replay catches exchanged receipts and shipments despite a matching stock total',
  { skip: ready ? false : 'Requires a JDK and an absolute JASMIN_JAR path', timeout: 180000 },
  async (t) => {
    const review = fileURLToPath(new URL('../target/review', import.meta.url));
    mkdirSync(review, { recursive: true });
    const root = mkdtempSync(join(review, 'jasmin-'));
    const dir = join(root, 'project'),
      scratch = join(root, 'control');
    const previous = process.env.FAST_ANYTHING_HOME;
    process.env.FAST_ANYTHING_HOME = join(root, 'artifacts');
    t.after(() => {
      if (previous === undefined) delete process.env.FAST_ANYTHING_HOME;
      else process.env.FAST_ANYTHING_HOME = previous;
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    cpSync(example, dir, { recursive: true, filter: (path) => !path.endsWith('.class') });
    const file = 'Stock.j';
    const original = readFileSync(join(dir, file), 'utf8');
    const engine = new Engine(dir);
    const scan = await engine.execute('scan', { calls: true, focus: file + '::afterShift' });
    const info = scan.scan.callReplay;
    assert.equal(info.adapter, 'driver');
    assert.equal(info.recorded, 3);
    assert.deepEqual(info.target, { file, line: 5, name: 'afterShift' });
    const rows = readFileSync(join(engine.vault.dir(scan.session), 'call-inputs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      rows.map((row) => row.value),
      [117, 86, 55],
    );
    for (const row of rows) assert.deepEqual(row.after, row.args);

    const draft = await engine.execute('prepare', { session: scan.session, mode: 'native' });
    const wrong = original.replace(/iload_([12])/g, (_, n) => (n === '1' ? 'iload_2' : 'iload_1'));
    assert.notEqual(wrong, original);
    writeFileSync(join(draft.workspace, file), wrong);
    // Build the edited program independently to prove the aggregate still matches.
    cpSync(dir, scratch, { recursive: true });
    writeFileSync(join(scratch, file), wrong);
    const run = (cmd, argv, input) =>
      spawnSync(cmd, argv, {
        cwd: scratch,
        env: { ...process.env, FAST_ANYTHING_MODE: input ? 'replay' : '' },
        input,
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
      });
    const built = run(process.execPath, ['build.mjs']);
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const command = (input) => run('java', ['-cp', '.', 'StockDriver'], input);
    const normal = command();
    assert.equal(normal.status, 0, normal.stderr);
    assert.equal(normal.stdout.trim(), '258');
    assert.equal(
      Number(normal.stdout),
      rows.reduce((total, row) => total + row.value, 0),
    );
    const probe = command('[120,9,12]\n');
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout), { value: 123, after: [120, 9, 12] });
    for (const bad of ['[-1,0,1]', '[0,1.5,2]', '[1000000,1,2]', '[1,2]']) {
      const invalid = command(bad + '\n');
      assert.notEqual(invalid.status, 0);
      assert.equal(invalid.stdout, '');
    }

    const check = await engine.execute('verify', {
      session: scan.session,
      attempt: draft.attempt.id,
      runs: 3,
    });
    assert.equal(check.attempt.result.status, 'rejected', check.attempt.result.reason);
    assert.match(check.attempt.result.reason, /mismatch on return value/);
    assert.equal(check.attempt.result.timing, undefined);
    assert.equal(readFileSync(join(dir, file), 'utf8'), original);
    assert.equal(existsSync(join(dir, 'Stock.class')), false);
  },
);
