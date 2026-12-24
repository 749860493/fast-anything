import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test(
  'the guided check preview defaults to No and pins the reviewed plan before running',
  { timeout: 12000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'fa-cli-check-'));
    const root = join(dir, 'project');
    mkdirSync(root);
    const file = join(root, 'fast-checks.json');
    const plan = JSON.stringify({
      schema: 1,
      checks: [{ id: 'assets', kind: 'size', artifact: 'bundle.txt', maxBytes: 30 }],
    });
    writeFileSync(file, plan);
    writeFileSync(join(root, 'bundle.txt'), 'built');
    const old = Object.getOwnPropertyDescriptor(process, 'stdin');
    const oldHome = process.env.FAST_ANYTHING_HOME;
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = function (value) {
      this.isRaw = value;
      return this;
    };
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    process.env.FAST_ANYTHING_HOME = join(dir, 'home');
    t.after(() => {
      Object.defineProperty(process, 'stdin', old);
      input.destroy();
      if (oldHome === undefined) delete process.env.FAST_ANYTHING_HOME;
      else process.env.FAST_ANYTHING_HOME = oldHome;
      rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    });
    const { Engine } = await import('../dist/engine.js');
    const { consoleUI } = await import('../dist/console.js');
    const { withKeyboard } = await import('../dist/menu.js');
    const { plain } = await import('../dist/terminal.js');
    const { render } = await import('../dist/ui.js');
    const e = new Engine(root);
    const choose = 'What would you like to do?';
    const confirm = 'Measure the listed build files?';
    const steps = [
      [choose, '/preview\r'],
      [confirm, '\r'],
      [choose, '/preview\r'],
      [confirm, '2\r', () => writeFileSync(file, plan + '\n')],
      [choose, '/preview\r'],
      [confirm, '2\r'],
      ['What next?', '/quit\r'],
    ];
    const calls = [],
      screens = [],
      errors = [];
    t.mock.method(console, 'error', (message) => errors.push(plain(message)));
    t.mock.method(console, 'log', () => {});
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (message, ...args) => {
      if (typeof message !== 'string') return write(message, ...args);
      const [target, keys, change] = steps[0] ?? [];
      if (target && plain(message).includes(target)) {
        steps.shift();
        setImmediate(() => {
          change?.();
          input.write(keys);
        });
      }
      return true;
    });
    await withKeyboard(() =>
      consoleUI(e, async (engine, command, o) => {
        calls.push({ command, ...o });
        const view = await engine.execute(command, o);
        screens.push(plain(render(view, false, true)));
        return view;
      }),
    );
    assert.deepEqual(steps, []);
    assert.deepEqual(
      calls.map((c) => c.command),
      Array(5).fill('check'),
    );
    assert.deepEqual(
      calls.map((c) => !!c.dryRun),
      [true, true, false, true, false],
    );
    assert.match(calls[2].planHash, /^[a-f0-9]{64}$/);
    assert.notEqual(calls[2].planHash, calls[4].planHash);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /changed after review/);
    assert.match(screens[0], /No project commands/);
    assert.match(screens.at(-1), /Passed · assets/);
    assert.equal(input.isRaw, false);
  },
);
