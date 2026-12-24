import { test } from 'node:test';
import assert from 'node:assert/strict';

import { tradeoffs } from '../dist/tradeoffs.js';
import { choose, rankedTradeoffs } from '../dist/optimizer.js';

const UNIT = { cpu: 'seconds', gpu: 'milliseconds', memory: 'bytes', vram: 'bytes' };
const near = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not close to ${expected}`);

// `n` samples whose median is `m` (exactly for odd n, within rounding for even n).
const series = (m, n) => Array.from({ length: n }, (_, i) => m * (1 + 0.01 * (i - (n - 1) / 2)));

// Mirrors the worker delta: ratio is after/before, low and high are before/after.
const reading = (spec, unit) => {
  const {
    ratio,
    before = 100,
    noise = 0.01,
    spread = 0.1,
    runs = 3,
  } = typeof spec === 'number' ? { ratio: spec } : spec;
  const after = before / ratio;
  return {
    ...(unit ? { unit } : { speedup: before / after }),
    ...(unit === 'milliseconds' ? { windowMs: 1 } : {}),
    before,
    after,
    ratio: after / before,
    saving: 1 - after / before,
    noise,
    low: ratio * (1 - spread),
    high: ratio * (1 + spread),
    samples: { base: series(before, runs), trial: series(after, runs), control: series(before, runs) },
  };
};

const make = (id, gains, mutate) => {
  const { speed, ...rest } = gains;
  const resources = Object.fromEntries(
    Object.entries(rest).map(([axis, spec]) => [axis, reading(spec, UNIT[axis])]),
  );
  const timing = { ...reading(speed), resources, minGain: 0, memoryRatio: null };
  const attempt = { id, choice: { kind: 'local' }, result: { status: 'keep', reason: 'test', timing } };
  mutate?.(attempt);
  return attempt;
};
const ids = (out) => out.frontier.map((f) => f.id);

test('a secondary gain inside the control drift is not credited and cannot hide a steady attempt', () => {
  // cpu lower bound 1.8 with 100% control drift: the worker would call this "same".
  const drift = make('drift', { speed: 1.5, cpu: { ratio: 2, noise: 1 } });
  const steady = make('steady', { speed: 1.5, cpu: 1.5 });
  const out = tradeoffs([drift, steady], ['speed', 'cpu']);
  assert.deepEqual(ids(out), ['steady', 'drift']);
  assert.equal(out.frontier[1].ratios.cpu, 1);
  near(out.frontier[1].score, Math.sqrt(1.35));
  assert.equal(out.preferred, 'steady');
  assert.deepEqual(out.rivals, ['drift']);
  assert.deepEqual(out.excluded, []);
});

test('a measured loss stays a loss even when the control is noisy', () => {
  const out = tradeoffs([make('loss', { speed: 2, cpu: { ratio: 0.8, noise: 0.5 } })], ['speed', 'cpu']);
  near(out.frontier[0].ratios.cpu, 0.72);
  near(out.frontier[0].ratios.speed, 1.8);
});

test('a difference far inside the sampling interval keeps both attempts visible', () => {
  const a = make('A', { speed: 1.5, memory: 1.5 });
  const b = make('B', { speed: 1.499, memory: 1.499 });
  for (const input of [
    [a, b],
    [b, a],
  ]) {
    const out = tradeoffs(input, ['speed', 'memory']);
    assert.deepEqual(ids(out), ['A', 'B']);
    assert.equal(out.preferred, 'A');
    assert.deepEqual(out.rivals, ['B']);
    assert.deepEqual(out.excluded, []);
  }
});

test('clear domination still drops the loser and a separated winner has no rivals', () => {
  const clear = tradeoffs(
    [make('A', { speed: 2, memory: 2 }), make('C', { speed: 1.2, memory: 1.2 })],
    ['speed', 'memory'],
  );
  assert.deepEqual(ids(clear), ['A']);
  assert.equal(clear.preferred, 'A');
  assert.equal(clear.rivals, undefined);

  const split = tradeoffs(
    [make('fast', { speed: 3, memory: 0.5 }), make('lean', { speed: 1.2, memory: 2 })],
    ['speed', 'memory'],
  );
  assert.deepEqual(ids(split), ['lean', 'fast']);
  assert.equal(split.preferred, 'lean');
  assert.equal(split.rivals, undefined);
});

test('GPU engine time under the 5 ms floor is unusable, as in the worker', () => {
  const brief = make('brief', { speed: 2, gpu: { ratio: 2, before: 4 } });
  const long = make('long', { speed: 2, gpu: { ratio: 2, before: 40 } });
  const out = tradeoffs([brief, long], ['speed', 'gpu']);
  assert.deepEqual(ids(out), ['long']);
  assert.deepEqual(out.excluded, ['brief']);
});

test('rejects readings with a reversed ratio or a reversed interval', () => {
  const cpu = (a) => a.result.timing.resources.cpu;
  const ratio = make('ratio', { speed: 2, cpu: 2 }, (a) => {
    cpu(a).ratio = cpu(a).before / cpu(a).after;
  });
  const bounds = make('bounds', { speed: 2, cpu: 2 }, (a) => {
    cpu(a).low = 1 / 2.2;
    cpu(a).high = 1 / 1.8;
  });
  const speedup = make('speedup', { speed: 2, cpu: 2 }, (a) => {
    a.result.timing.speedup = 0.5;
  });
  const out = tradeoffs([ratio, bounds, speedup], ['speed', 'cpu']);
  assert.deepEqual(out.frontier, []);
  assert.deepEqual(out.excluded, ['bounds', 'ratio', 'speedup']);
});

test('accepts an even run count whose median is the midpoint of the two central runs', () => {
  const even = make('even', { speed: { ratio: 2, runs: 4 }, memory: { ratio: 2, runs: 4 } });
  const out = tradeoffs([even], ['speed', 'memory']);
  assert.deepEqual(ids(out), ['even']);
  assert.equal(out.preferred, 'even');
});

const session = (objectives, attempts) => ({ search: { goal: 'speed', objectives }, attempts });

test('rankedTradeoffs names a preferred attempt exactly when choose applies it', () => {
  const anchored = session(['speed', 'memory'], [make('a', { speed: 2, memory: 2 })]);
  assert.equal(rankedTradeoffs(anchored).preferred, 'a');
  assert.equal(choose(anchored)?.id, 'a');

  for (const objectives of [['memory', 'speed'], ['speed']]) {
    const s = session(objectives, [make('a', { speed: 2, memory: 2 })]);
    const ranked = rankedTradeoffs(s);
    assert.deepEqual(ids(ranked), ['a'], 'the frontier stays visible');
    assert.equal(ranked.preferred, undefined);
    assert.equal(ranked.rivals, undefined);
    assert.equal(choose(s), undefined);
  }
});

test('equivalent spellings of one cap keep a verified attempt eligible', () => {
  const attempt = (maxTime) => ({
    ...make('a', { speed: { ratio: 2, before: 1 } }, (a) => {
      a.result.timing.limits = { status: 'pass' };
    }),
    objective: { goal: 'speed', maxTime },
  });
  const same = { objective: { goal: 'speed', maxTime: '2000ms' }, attempts: [attempt('2s')] };
  assert.equal(choose(same)?.id, 'a');
  const other = { objective: { goal: 'speed', maxTime: '2000ms' }, attempts: [attempt('3s')] };
  assert.equal(choose(other), undefined, 'a different amount is still a different objective');
});
