import { test } from 'node:test';
import assert from 'node:assert/strict';

import { tradeoffs } from '../dist/tradeoffs.js';

const UNIT = { cpu: 'seconds', gpu: 'milliseconds', memory: 'bytes', vram: 'bytes' };
const near = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not close to ${expected}`);

// Three samples whose median is exactly `m`.
const series = (m) => [m * 0.99, m, m * 1.01];

// A valid reading whose point ratio is `ratio`; the lower bound is 0.9 * ratio.
const reading = (ratio, unit) => {
  const before = 100;
  const after = 100 / ratio;
  const r = {
    before,
    after,
    ratio: after / before,
    noise: 0.01,
    ...(unit === 'milliseconds' ? { windowMs: 1 } : {}),
    low: ratio * 0.9,
    high: ratio * 1.1,
    samples: { base: series(before), trial: series(after), control: series(before) },
  };
  return unit ? { unit, ...r } : r;
};

const make = (id, gains, { status = 'keep', mutate } = {}) => {
  const { speed, ...rest } = gains;
  const resources = {};
  for (const [axis, ratio] of Object.entries(rest)) resources[axis] = reading(ratio, UNIT[axis]);
  const timing = {
    ...(speed === undefined ? {} : reading(speed)),
    resources,
    speedup: speed,
    noise: 0,
    minGain: 0,
    memoryRatio: null,
  };
  const attempt = { id, result: { status, reason: 'test', timing } };
  if (mutate) mutate(attempt);
  return attempt;
};

test('uses the conservative lower bound as the ratio and the geometric mean as the score', () => {
  const out = tradeoffs([make('a', { speed: 2, cpu: 1.5 })], ['speed', 'cpu']);
  assert.deepEqual(out.axes, ['speed', 'cpu']);
  assert.equal(out.frontier.length, 1);
  near(out.frontier[0].ratios.speed, 1.8);
  near(out.frontier[0].ratios.cpu, 1.35);
  near(out.frontier[0].score, Math.sqrt(1.8 * 1.35));
  assert.equal(out.preferred, 'a');
  assert.deepEqual(out.excluded, []);
});

test('rejects intervals that exclude their own point estimate', () => {
  const lowered = make(
    'lowered',
    { speed: 2 },
    {
      mutate: (a) => {
        a.result.timing.low = 1.2;
      },
    },
  );
  const inflated = make(
    'inflated',
    { speed: 2 },
    {
      mutate: (a) => {
        a.result.timing.low = 5;
        a.result.timing.high = 6;
      },
    },
  );
  const out = tradeoffs([lowered, inflated], ['speed']);
  const byId = Object.fromEntries(out.frontier.map((f) => [f.id, f.ratios.speed]));
  assert.deepEqual(out.excluded, ['inflated']);
  near(byId.lowered, 1.2);
  assert.deepEqual(tradeoffs([lowered], ['speed']).frontier[0].ratios, { speed: 1.2 });
});

test('keeps Pareto non-dominated alternatives and drops dominated ones', () => {
  const a = make('A', { speed: 3, memory: 0.5 });
  const b = make('B', { speed: 1.2, memory: 2 });
  const c = make('C', { speed: 1.1, memory: 1.5 }); // dominated by B
  const out = tradeoffs([a, b, c], ['speed', 'memory']);
  assert.deepEqual(
    out.frontier.map((f) => f.id),
    ['B', 'A'],
  );
  assert.equal(out.preferred, 'B');
  assert.deepEqual(out.excluded, [], 'dominated attempts are valid, not excluded');
});

test('leaves ties visible, orders them by id and names no preferred attempt', () => {
  const a = make('a', { speed: 2, memory: 2 });
  const b = make('b', { speed: 2, memory: 2 });
  const forward = tradeoffs([a, b], ['speed', 'memory']);
  const backward = tradeoffs([b, a], ['speed', 'memory']);
  assert.deepEqual(
    forward.frontier.map((f) => f.id),
    ['a', 'b'],
  );
  assert.equal(forward.frontier[0].score, forward.frontier[1].score);
  assert.equal(forward.preferred, undefined);
  assert.deepEqual(forward, backward);
});

test('does not name a preferred attempt without a conservative net gain', () => {
  const out = tradeoffs([make('flat', { speed: 1 })], ['speed']);
  assert.equal(out.frontier.length, 1);
  near(out.frontier[0].score, 0.9);
  assert.equal(out.preferred, undefined);
});

test('excludes attempts with a missing axis instead of treating it as zero', () => {
  const partial = make('partial', { speed: 9 });
  const full = make('full', { speed: 1.5, memory: 1.5 });
  const out = tradeoffs([partial, full], ['speed', 'memory']);
  assert.deepEqual(
    out.frontier.map((f) => f.id),
    ['full'],
  );
  assert.deepEqual(out.excluded, ['partial']);
});

test('only validates the requested axes', () => {
  const bad = make(
    'x',
    { speed: 2, vram: 2 },
    {
      mutate: (a) => {
        a.result.timing.resources.vram.unit = 'seconds';
      },
    },
  );
  assert.deepEqual(
    tradeoffs([bad], ['speed']).frontier.map((f) => f.id),
    ['x'],
  );
  assert.deepEqual(tradeoffs([bad], ['speed', 'vram']).excluded, ['x']);
});

test('accepts every axis with its own unit', () => {
  const all = make('all', { speed: 2, cpu: 2, memory: 2, gpu: 2, vram: 2 });
  const out = tradeoffs([all], ['speed', 'cpu', 'memory', 'gpu', 'vram']);
  assert.equal(out.frontier.length, 1);
  near(out.frontier[0].score, 1.8);
});

const cpu = (a) => a.result.timing.resources.cpu;
const invalid = [
  [
    'disagreed independent interval',
    (a) => {
      a.result.timing.recheck = { agrees: false };
    },
  ],
  [
    'insufficient CPU time',
    (a) => {
      a.result.timing.resources.cpu.samples.control = [0.01, 0.02, 0.03];
    },
  ],
  [
    'missing resource noise',
    (a) => {
      delete cpu(a).noise;
    },
  ],
  [
    'different number of measurements',
    (a) => {
      for (const key of ['base', 'trial', 'control']) cpu(a).samples[key].push(...cpu(a).samples[key]);
    },
  ],
  [
    'rejected status',
    (a) => {
      a.result.status = 'rejected';
    },
  ],
  [
    'inconclusive status',
    (a) => {
      a.result.status = 'inconclusive';
    },
  ],
  [
    'missing result',
    (a) => {
      delete a.result;
    },
  ],
  [
    'missing timing',
    (a) => {
      delete a.result.timing;
    },
  ],
  [
    'null resource',
    (a) => {
      a.result.timing.resources.cpu = null;
    },
  ],
  [
    'zero after',
    (a) => {
      a.result.timing.after = 0;
    },
  ],
  [
    'negative before',
    (a) => {
      cpu(a).before = -1;
    },
  ],
  [
    'NaN low',
    (a) => {
      a.result.timing.low = Number.NaN;
    },
  ],
  [
    'infinite high',
    (a) => {
      cpu(a).high = Number.POSITIVE_INFINITY;
    },
  ],
  [
    'low above high',
    (a) => {
      cpu(a).low = 100;
    },
  ],
  [
    'string number',
    (a) => {
      cpu(a).before = '100';
    },
  ],
  [
    'wrong cpu unit',
    (a) => {
      cpu(a).unit = 'milliseconds';
    },
  ],
  [
    'missing unit',
    (a) => {
      delete cpu(a).unit;
    },
  ],
  [
    'missing samples',
    (a) => {
      delete cpu(a).samples;
    },
  ],
  [
    'fewer than three samples',
    (a) => {
      for (const k of ['base', 'trial', 'control']) cpu(a).samples[k] = cpu(a).samples[k].slice(0, 2);
    },
  ],
  [
    'unequal sample lengths',
    (a) => {
      cpu(a).samples.control.push(100);
    },
  ],
  [
    'non-positive sample',
    (a) => {
      a.result.timing.samples.trial[0] = 0;
    },
  ],
  [
    'non-finite sample',
    (a) => {
      cpu(a).samples.base[2] = Number.NaN;
    },
  ],
  [
    'sample median that disagrees with before',
    (a) => {
      a.result.timing.before = 150;
    },
  ],
  [
    'sample median that disagrees with after',
    (a) => {
      cpu(a).after *= 2;
    },
  ],
];

for (const [name, mutate] of invalid) {
  test(`skips an otherwise dominant attempt with ${name}`, () => {
    // Without the corruption `bad` would dominate `good` on both axes.
    const bad = make('bad', { speed: 5, cpu: 5 }, { mutate });
    const good = make('good', { speed: 1.5, cpu: 1.5 });
    const out = tradeoffs([bad, good], ['speed', 'cpu']);
    assert.deepEqual(
      out.frontier.map((f) => f.id),
      ['good'],
    );
    assert.deepEqual(out.excluded, ['bad']);
  });
}

test('excludes every attempt that shares a duplicated id', () => {
  const out = tradeoffs(
    [make('dup', { speed: 2 }), make('dup', { speed: 3 }), make('ok', { speed: 1.5 })],
    ['speed'],
  );
  assert.deepEqual(
    out.frontier.map((f) => f.id),
    ['ok'],
  );
  assert.deepEqual(out.excluded, ['dup']);
});

test('treats unknown or empty axes as nothing eligible', () => {
  const good = make('good', { speed: 2 });
  for (const axes of [[], ['speed', 'bogus']]) {
    const out = tradeoffs([good], axes);
    assert.deepEqual(out.frontier, []);
    assert.deepEqual(out.excluded, ['good']);
    assert.equal(out.preferred, undefined);
  }
});

test('tolerates malformed entries without throwing', () => {
  const out = tradeoffs([null, 7, {}, { id: 3 }, { id: 'no-result' }, make('ok', { speed: 2 })], ['speed']);
  assert.deepEqual(
    out.frontier.map((f) => f.id),
    ['ok'],
  );
  assert.deepEqual(out.excluded, ['no-result']);
});

test('is pure and does not mutate its input and repeats its output', () => {
  const input = [make('a', { speed: 2, cpu: 1.2 }), make('b', { speed: 1.2, cpu: 2 })];
  const snapshot = structuredClone(input);
  const first = tradeoffs(input, ['speed', 'cpu']);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(tradeoffs(input, ['speed', 'cpu']), first);
});
