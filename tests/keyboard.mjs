// Launch in a fresh Node process so testing raw input cannot alter the test runner.
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mode = process.argv[2];
const input = new PassThrough();
const output = process.stdout;
input.isTTY = true;
input.isRaw = false;
input.setRawMode = function (value) {
  this.isRaw = value;
  return this;
};
Object.defineProperty(process, 'stdin', { value: input });
for (const [key, value] of Object.entries({ isTTY: true, rows: 24, columns: 82 }))
  Object.defineProperty(output, key, { value, writable: true });
process.env.TERM = 'xterm-256color';
process.env.FAST_ANYTHING_LOGO = 'plain';
delete process.env.FORCE_COLOR;
if (mode === 'mono') process.env.NO_COLOR = '1';
else delete process.env.NO_COLOR;
const home = mkdtempSync(join(tmpdir(), 'fa-keyboard-'));
process.env.FAST_ANYTHING_HOME = home;
process.on('exit', () => rmSync(home, { force: true, recursive: true, maxRetries: 4 }));

let screen = '',
  onWrite;
output.write = (s) => {
  const message = String(s);
  screen += message;
  onWrite?.(message);
  return true;
};
const { choose, MenuInterrupt, confirm, text, watchStop } = await import('../dist/menu.js');
const before = process.listenerCount('SIGINT');
const entries = [
  { value: 'a', label: 'First' },
  { value: 'b', label: 'Second item' },
  { value: 'c', label: 'Third item' },
];
const tick = () => new Promise((resolve) => setImmediate(resolve));
if (mode === 'demo') {
  const steps = [
    ['What would you like to do?', '/demo\r'],
    ['Try an example in a copy', '/measure\r'],
    ['Example complete', '/details\r'],
    ['Example complete', '/quit\r'],
  ];
  const deadline = setTimeout(() => {
    throw Error('Missing keyboard step ' + steps[0]?.[0] + ': ' + screen.slice(-700));
  }, 47000);
  onWrite = (message) => {
    if (!steps.length || !message.includes(steps[0][0])) return;
    const [, keys] = steps.shift();
    setImmediate(() => {
      input.write(keys);
      if (!steps.length) clearTimeout(deadline);
    });
  };
  process.argv = [process.execPath, 'dist/cli.js', '--cwd', 'examples/v4-memory'];
  await import('../dist/cli.js');
  process.on('beforeExit', () => {
    assert.equal(steps.length, 0);
    assert.match(screen, /Output checks passed on every run/);
    assert.match(screen, /Peak memory/);
    assert.match(screen, /Observed range/);
    assert.equal(input.isRaw, false);
    assert.equal(input.listenerCount('keypress'), 0);
  });
} else {
  if (mode === 'interrupt') {
    const result = choose('Stop here', entries);
    input.write('\x03');
    await assert.rejects(result, MenuInterrupt);
  } else if (mode === 'confirm') {
    const result = confirm({ message: 'Change the original files?', initialValue: false });
    input.write('\r');
    assert.equal(await result, false);
    const approved = confirm({ message: 'Change the original files?', initialValue: false });
    input.write('\x1b[B\r');
    assert.equal(await approved, true);
  } else if (mode === 'text') {
    const result = text({
      message: 'Type a command',
      validate: (v) => (v === 'xyz' ? 'Retry' : undefined),
    });
    input.write('xyz\r');
    await tick();
    input.write('node app.mjs\r');
    assert.equal(await result, 'node app.mjs');
    assert.match(screen, /Retry/);
    const menu = choose('Again', entries);
    input.write('2\r');
    assert.equal(await menu, 'b');
  } else if (mode === 'running') {
    let stopped = 0;
    const release = watchStop(() => stopped++);
    input.write('\r\r\x03');
    await tick();
    assert.equal(stopped, 1);
    release();
    const menu = choose('Again', entries);
    await tick();
    input.write('3\r');
    assert.equal(await menu, 'c');
  } else {
    for (let i = 0; i < 15; i++) {
      const result = choose('Pick', entries);
      assert.equal(input.isRaw, true);
      output.columns = 38 + i;
      output.rows = 10;
      output.emit('resize');
      input.write('/secx\x7f\r');
      assert.equal(await result, 'b');
      assert.equal(input.isRaw, false);
      assert.equal(input.listenerCount('keypress'), 0);
    }
    assert.equal(screen.includes('\x1b[1;48;2;'), mode === 'color');
    if (mode === 'mono') assert.ok(!/\x1b\[[\d;]*m/.test(screen));
  }
  assert.equal(process.listenerCount('SIGINT'), before);
  assert.equal(input.isRaw, false);
  assert.equal(input.listenerCount('keypress'), 0);
  assert.equal(output.listenerCount('resize'), 0);
  assert.ok(screen.endsWith('\x1b[?25h'));
}
