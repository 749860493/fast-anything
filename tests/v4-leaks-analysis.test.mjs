import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../dist/leaks/analysis.js';

const series = (shape, base = 50_000_000) =>
  Array.from({ length: 11 }, (_, seq) => ({ seq, bytes: base + shape(seq), rss: null, sites: [] }));
const judge = (shape, base) => analyze(series(shape, base), 100);
const leak = (i) => i * 100_000;
const flat = () => 0;
const nothing = { growthBytes: 0, bytesPerCall: 0, sites: [], trendBytes: 0, noiseBytes: 0 };

test('flags a steady leak identically on low and high baselines', () => {
  for (const base of [0, 5_000, 50_000_000, 6_000_000_000]) {
    const { reason, ...result } = judge(leak, base);
    assert.deepEqual(result, {
      status: 'growth',
      growthBytes: 1_000_000,
      bytesPerCall: 1_000,
      sites: [],
      trendBytes: 100_000,
      noiseBytes: 0,
    });
    assert.match(reason, /kept rising/);
  }
});

test('tolerates ordinary jitter on a leak', () => {
  const jitter = [0, 3000, -2000, 5000, -4000, 2000, -3000, 4000, -1000, 2000, 0];
  for (const base of [5_000, 4_000_000_000]) {
    const result = judge((i) => leak(i) + jitter[i], base);
    assert.equal(result.status, 'growth');
    assert.ok(result.noiseBytes > 0 && result.noiseBytes < 5_000);
  }
});

test('one large outlier neither creates a leak nor turns one stable', () => {
  for (const size of [50_000_000, -50_000_000]) {
    for (let at = 0; at <= 10; at++) {
      const spike = (i) => (i === at ? size : 0);
      assert.equal(judge(spike, 100_000_000).status, 'stable', `flat ${at} ${size}`);
      const result = judge((i) => leak(i) + spike(i), 100_000_000);
      assert.notEqual(result.status, 'stable', `leak ${at} ${size}`);
      assert.equal(result.trendBytes, 100_000);
      if (at >= 1 && at <= 6) assert.equal(result.status, 'growth', `leak ${at} ${size}`);
    }
  }
});

test('reports no sustained growth for quiet, falling, stepped and plateaued runs', () => {
  const shapes = {
    flat,
    decreasing: (i) => -leak(i),
    drift: (i) => i * 2_000,
    coldStart: (i) => [0, 6_000_000, 8_000_000, 8_500_000][i] ?? 8_600_000,
    plateau: (i) => [0, 200_000, 370_000, 510_000, 620_000, 700_000, 750_000][i] ?? 770_000,
    boundedCache: (i) => Math.min(i, 7) * 100_000,
    twoSteps: (i) => (i >= 4 ? 8_000_000 : 0) + (i >= 9 ? 8_000_000 : 0),
  };
  for (let at = 1; at <= 10; at++) shapes[`step${at}`] = (i) => (i >= at ? 8_000_000 : 0);
  for (const base of [20_000_000, 5_000_000_000]) {
    for (const [name, shape] of Object.entries(shapes)) {
      const result = judge(shape, base);
      assert.equal(result.status, 'stable', name);
      assert.match(result.reason, /^No sustained growth was observed in this run\./, name);
    }
  }
  assert.equal(judge(shapes.decreasing).growthBytes, -1_000_000);
  assert.equal(judge(shapes.decreasing).trendBytes, -100_000);
});

test('never flags a sawtooth in any phase', () => {
  for (let period = 2; period <= 8; period++) {
    for (let phase = 0; phase < period; phase++) {
      const result = judge((i) => ((i + phase) % period) * 300_000);
      assert.notEqual(result.status, 'growth', `period ${period} phase ${phase}`);
    }
  }
});

test('withholds a verdict when a rise is slowing, stalled, late or released', () => {
  const shapes = {
    slowing: (i) => Math.round(1_000_000 * (1 - 0.8 ** i)),
    stalled: (i) => Math.min(i, 9) * 100_000,
    lateOnset: (i) => Math.max(0, i - 5) * 100_000,
    released: (i) => (i === 10 ? 0 : leak(i)),
  };
  for (const [name, shape] of Object.entries(shapes)) {
    assert.equal(judge(shape).status, 'inconclusive', name);
  }
});

test('never calls missing or invalid measurements stable', () => {
  const good = () => series(flat);
  const hole = good();
  delete hole[4];
  const broken = [undefined, [], good().slice(1), [...good(), good()[0]], new Array(11), hole];
  const faults = [
    ['seq', 9],
    ['bytes', undefined],
    ['bytes', null],
    ['bytes', '100'],
    ['bytes', NaN],
    ['bytes', Infinity],
    ['bytes', -1],
    ['bytes', 1.5],
    ['bytes', 2 ** 53],
    ['rss', undefined],
    ['rss', NaN],
  ];
  for (const [field, value] of faults) {
    const samples = good();
    samples[3][field] = value;
    broken.push(samples);
  }
  const results = broken.map((samples) => analyze(samples, 100));
  for (const calls of [0, -1, 1.5, NaN, Infinity, undefined]) results.push(analyze(good(), calls));
  for (const { reason, ...result } of results) {
    assert.deepEqual(result, { status: 'inconclusive', ...nothing });
    assert.ok(reason);
  }
});

test('attributes growth to the positive final sites only', () => {
  const sites = [3, 10, -5, 0, 7, 1, 9, 2, 8, 4, 6, 5].map((size, i) => ({
    file: 'app.js',
    line: i + 1,
    bytes: size * 100,
  }));
  const original = structuredClone(sites);
  const samples = series(leak);
  samples[9].sites = [{ file: 'old.js', line: 1, bytes: 999_999 }];
  samples[10].sites = sites;
  assert.deepEqual(
    analyze(samples, 1).sites.map((site) => site.bytes),
    [1000, 900, 800, 700, 600, 500, 400, 300],
  );
  assert.deepEqual(sites, original);

  const quiet = series(flat);
  quiet[10].sites = sites;
  assert.deepEqual(analyze(quiet, 1).sites, []);
});

test('keeps reasons free of colons and semicolons', () => {
  const results = [
    judge(leak),
    judge(flat),
    judge((i) => Math.min(i, 7) * 100_000),
    judge((i) => (i >= 4 ? 8_000_000 : 0) + (i >= 9 ? 8_000_000 : 0)),
    judge((i) => Math.min(i, 9) * 100_000),
    analyze([], 1),
    analyze(series(flat), 0),
    analyze(new Array(11), 1),
  ];
  assert.equal(new Set(results.map((result) => result.reason)).size, results.length);
  for (const { reason } of results) assert.doesNotMatch(reason, /[:;]/);
});
