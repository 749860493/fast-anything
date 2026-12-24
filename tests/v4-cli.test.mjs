import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MenuState, menuFrame } from '../dist/menu.js';
import { columns, clip, plain, wrap } from '../dist/terminal.js';
import { activity, LiveProgress } from '../dist/progress.js';
import { parseCommand, reportFile, homeFor } from '../dist/console.js';
import { helpData } from '../dist/help.js';
import { render } from '../dist/ui.js';
import { choose } from '../dist/optimizer.js';

const items = Array.from({ length: 110 }, (_, i) => ({
  label: 'Project v4 表👩🏽‍💻 / ' + i + ' \x1b[2J',
  hint: 'A longer hint · a long folder path \n\r',
  value: String(i),
}));

test('selection, filtering, cursor wrap and paging fit the available screen', () => {
  const state = new MenuState('What would you like to do?', items, [
    { value: 'more', label: 'Find another action', keywords: 'hidden git' },
  ]);
  const press = (name, s, ctrl = false) => state.key(s, { name, ctrl }, 6);
  press('up');
  assert.equal(state.current.value, '109');
  press('down');
  assert.equal(state.current.value, '0');
  press('pagedown');
  assert.equal(state.current.value, '6');
  press('end');
  press('pageup');
  assert.equal(state.current.value, '103');
  for (const w of [12, 22, 28, 34, 40, 46, 54, 57, 58, 66, 72, 80, 100, 170]) {
    for (const rows of [2, 3, 4, 5, 8, 9, 10, 12, 16, 24, 55]) {
      const { lines } = menuFrame(state, w, rows);
      assert.ok(lines.length < rows);
      assert.equal(lines.filter((l) => plain(l).includes('›')).length, 1);
      assert.ok(
        lines.every((l) => columns(l) <= w && !/[\n\r]|\x1b\[2J/.test(l)),
        w + 'x' + rows + ' ' + lines.join('|'),
      );
    }
  }
  press('home');
  press('9', '9');
  assert.equal(state.current.value, '8');
  press('f', '\x06', true);
  for (const c of 'git hidden') press(c, c);
  assert.equal(state.current.value, 'more');
  press('x', 'x');
  assert.equal(state.current, undefined);
  assert.equal(press('return', '\r'), 'redraw');
  press('backspace');
  assert.equal(press('return', '\r'), 'select');
  press('escape');
  assert.equal(state.visible.length, 110);
  assert.equal(press('escape'), 'back');
  assert.equal(press('c', '\x03', true), 'interrupt');
});

test('home searches tools beyond the visible menu and never turns a write into a shortcut', () => {
  const { home, more } = homeFor(undefined, { git: true, scenario: true, checks: false });
  const m = new MenuState('Project', home, more);
  m.search('git history');
  assert.equal(m.current.value, 'investigate');
  m.search('vram');
  assert.equal(m.current.value, 'save');
  for (const value of ['apply', 'undo', 'init']) {
    assert.ok(
      !homeFor(undefined, {}, { title: 'x', effect: value, command: value, args: {} }).home.some(
        (i) => i.value === 'suggested',
      ),
    );
  }
});

test('column widths preserve complete human names, emoji sequences and safe Windows paths', () => {
  for (const [s, n] of [
    ['表', 2],
    ['e\u0301', 1],
    ['👩🏽‍💻', 2],
    ['🇮🇹', 2],
    ['🧑‍🔬', 2],
    ['abc', 3],
  ]) {
    assert.equal(columns(s), n);
    assert.equal(clip(s + 'abc', n + 1), s + '…');
    assert.ok(wrap(s.repeat(5), n * 2).every((t) => columns(t) <= n * 2));
  }
  assert.deepEqual(parseCommand('python main.py .\\data\\ --verbose'), [
    'python',
    'main.py',
    '.\\data\\',
    '--verbose',
  ]);
  assert.deepEqual(parseCommand('tool "C:\\A B\\files\\" --quiet'), [
    'tool',
    'C:\\A B\\files\\',
    '--quiet',
  ]);
  assert.deepEqual(parseCommand('node app.mjs one\\ two'), ['node', 'app.mjs', 'one two']);
});

test('progress reports real counters, remaining context and cleanup without exceeding narrow columns', () => {
  const job = activity('optimize', { goal: 'vram', budget: 300 });
  const p = new LiveProgress(0, job);
  for (const status of [
    'Snapshotting project',
    'Checking process memory · batch 2 / 10',
    'abcdef12 · Benchmark 9 / 21   ·   Trial',
  ]) {
    p.update(status, 1100);
    for (const w of [28, 32, 49, 50, 59, 64, 67, 71, 74, 89, 104])
      for (const line of p.lines(w, 89200, 3)) assert.ok(columns(line) <= w, line);
  }
  const large = p.lines(84, 89200, 3).join('\n');
  assert.match(large, /Ctrl\+C Stop/);
  assert.match(large, /Reduce video memory/);
  assert.match(large, /5m budget/);
  assert.match(large, /9 \/ 21/);
  assert.match(large, /1m 29s/);
});

test('report opener accepts only the generated project paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fast report '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'run-97'));
  for (const path of [join(dir, 'studio.html'), join(dir, 'run-97', 'report.html')]) {
    writeFileSync(path, '<p>Report</p>');
    assert.equal(reportFile(dir, path), realpathSync(path));
  }
  for (const path of [
    'report.html',
    '../studio.html',
    'a/../../report.html',
    'C:\\a.exe',
    'run-97/report.html.cmd',
    'studio.html --shell',
  ])
    assert.throws(() => reportFile(dir, join(dir, path)));
});

test('OS-level growth carries no collected-heap or leak diagnosis', () => {
  const checkpoints = Array.from({ length: 11 }, (_, i) => ({ bytes: 1024 * 1024 * (i + 4) }));
  const output = render({
    action: 'leaks',
    leaks: {
      runtime: 'resident',
      counter: 'rss',
      mode: 'service',
      reason: 'Growth across runs.',
      status: 'growth',
      callsPerBatch: 5,
      passes: [{ checkpoints }, { checkpoints }],
      bytesPerCall: 256000,
      sites: [],
    },
  });
  assert.match(output, /Sustained process memory growth/);
  assert.match(output, /Child processes are excluded/);
  assert.doesNotMatch(output, /garbage collection|Possible memory leak|Python|Node\.js|allocation site/);
});

test('help follows the command and percentages stay distinct from machine fractions', () => {
  assert.match(helpData('leaks').flags['inputs FILE'], /arrays of function arguments/);
  assert.match(helpData('scan').flags['inputs FILE'], /stdin/);
  assert.ok('resident' in helpData('leaks').flags);
  for (const command of ['go', 'prepare', 'verify', 'optimize', 'guard', 'investigate']) {
    const flags = helpData(command).flags;
    assert.ok('goal NAME' in flags);
    assert.ok('max-slowdown PERCENT' in flags);
    assert.equal('max-growth PERCENT' in flags, ['guard', 'investigate'].includes(command));
  }
});

test('an earlier winner cannot be reused under a different metric or slowdown allowance', () => {
  const result = {
    status: 'keep',
    timing: { goal: 'memory', maxSlowdown: 0.15, low: 2, resources: { memory: { low: 1.55 } } },
  };
  const s = {
    attempts: [{ id: 'a1', result, choice: { kind: 'local' } }],
    objective: { goal: 'memory', slowdown: 0.15 },
  };
  assert.equal(choose(s)?.id, 'a1');
  for (const objective of [
    { goal: 'speed' },
    { goal: 'balanced' },
    { goal: 'memory', slowdown: 0.05 },
    { goal: 'cpu', slowdown: 0.15 },
  ])
    assert.equal(choose({ ...s, objective }), undefined);
});

for (const mode of ['color', 'mono', 'interrupt', 'confirm', 'text', 'running', 'demo']) {
  test('keyboard session · ' + mode, { timeout: 60000 }, () => {
    const res = spawnSync(process.execPath, ['tests/keyboard.mjs', mode], {
      encoding: 'utf8',
      timeout: 55000,
      windowsHide: true,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr + '\n' + res.stdout.slice(-600));
  });
}
