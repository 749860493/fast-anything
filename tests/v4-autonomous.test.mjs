import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../dist/engine.js';
import { resumeOptions } from '../dist/optimizer.js';

function project(t) {
  const box = mkdtempSync(join(tmpdir(), 'fast autonomous tests '));
  const root = join(box, 'example');
  const prev = process.env.FAST_ANYTHING_HOME;
  process.env.FAST_ANYTHING_HOME = join(box, 'home');
  t.after(() => {
    if (prev === undefined) delete process.env.FAST_ANYTHING_HOME;
    else process.env.FAST_ANYTHING_HOME = prev;
    rmSync(box, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(root);
  return { root, write: (file, body) => writeFileSync(join(root, file), body) };
}

test('a new scope on a resumed session drops the saved group and strategy', () => {
  const saved = {
    argv: ['node', 'main.mjs'],
    focus: 'a.js::f',
    also: ['a.js::g'],
    strategy: 'algorithm-12',
    target: 'rust',
    agent: 'editor',
  };
  const snapshot = structuredClone(saved);

  const same = resumeOptions(saved, { session: 's1' });
  assert.equal(same.focus, 'a.js::f');
  assert.deepEqual(same.also, ['a.js::g']);
  assert.equal(same.strategy, 'algorithm-12');
  assert.equal(same.agent, undefined);

  const moved = resumeOptions(saved, { session: 's1', focus: 'b.js::h' });
  assert.equal(moved.focus, 'b.js::h');
  assert.equal(moved.also, undefined);
  assert.equal(moved.bundle, undefined);
  assert.equal(moved.strategy, undefined);
  assert.equal(moved.target, 'rust');

  const native = resumeOptions(saved, { session: 's1', mode: 'native' });
  assert.equal(native.target, undefined);
  assert.equal(native.strategy, undefined);
  assert.deepEqual(native.also, ['a.js::g']);

  const port = resumeOptions(saved, { session: 's1', target: 'zig' });
  assert.equal(port.mode, 'port');
  assert.equal(port.strategy, undefined);
  assert.equal(port.also, undefined);

  const pinned = resumeOptions(saved, { session: 's1', focus: 'b.js::h', strategy: 'cache' });
  assert.equal(pinned.strategy, 'cache');
  assert.deepEqual(saved, snapshot);
});

test(
  'a draft saved at the budget boundary stays available without starting extra work',
  { timeout: 140000 },
  async (t) => {
    const { root, write } = project(t);
    write(
      'app.mjs',
      'export function answer(){const end=performance.now()+165;while(performance.now()<end){} return 42;}',
    );
    write('main.mjs', "import {answer} from './app.mjs'; console.log(answer());");
    // Move the monotonic clock past the budget once the first trial starts,
    // so the next phase boundary ends the search deterministically.
    const real = performance.now.bind(performance);
    let skew = 0;
    Object.defineProperty(performance, 'now', { configurable: true, value: () => real() + skew });
    t.after(() => delete performance.now);
    const engine = new Engine(root, (text) => {
      if (!skew && /^Preparing \S+ · /.test(text)) skew = 601_000;
    });
    const view = await engine.execute('optimize', {
      argv: ['node', 'main.mjs'],
      mode: 'native',
      focus: 'app.mjs',
      whole: true,
      runs: 3,
      limit: 1,
      budget: 600,
      autonomous: true,
    });
    assert.ok(skew, 'the first trial never started');
    assert.ok(view.search.elapsed >= 600);
    assert.equal(view.winner, undefined);
    assert.equal(view.search.stop, 'budget');
    assert.ok(view.workspace && existsSync(join(view.workspace, 'app.mjs')));
    assert.match(view.brief, /Edit only app\.mjs/);
    assert.equal(view.currentAttempt, view.attempt.id);
    const status = await engine.execute('status', { session: view.session });
    assert.equal(status.workspace, view.workspace);
  },
);

test(
  'status and a bare verify keep the selected draft even if other trials are newer',
  { timeout: 240000 },
  async (t) => {
    const python = ['python3', 'python'].find((bin) => spawnSync(bin, ['--version']).status === 0);
    if (!python) return t.skip('Python is not on PATH.');
    const { root, write } = project(t);
    write(
      'app.py',
      [
        'def work(n):',
        '    seen = {}',
        '    for i in range(n):',
        '        seen[i % 97] = seen.get(i % 97, 0) + (i * i) % 7',
        '    return sum(seen.values())',
        '',
      ].join('\n'),
    );
    write('main.py', 'from app import work\nprint(work(600000))\n');
    const engine = new Engine(root);
    const view = await engine.execute('optimize', {
      argv: [python, 'main.py'],
      runs: 3,
      budget: 200,
      autonomous: true,
    });
    // Without an installed port compiler only one draft is created.
    if (!view.workspace || view.attempts.length < 2)
      return t.skip('This machine did not produce a draft followed by another trial.');
    assert.equal(view.search.stop, 'needs-edit');
    assert.equal(view.currentAttempt, view.attempt.id);
    const status = await engine.execute('status', { session: view.session });
    assert.equal(status.workspace, view.workspace);
    assert.equal(status.currentAttempt, view.attempt.id);
    assert.deepEqual(
      status.attempts.map((a) => a.id),
      view.attempts.map((a) => a.id),
    );
    assert.equal(status.actions[0].args.attempt, view.attempt.id);
    const checked = await engine.execute('verify', { session: view.session });
    assert.equal(checked.attempt.id, view.attempt.id);
  },
);
