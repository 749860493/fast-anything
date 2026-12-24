import type { Timing } from './model.js';
import { labels, targetMetric } from './measurements.js';

// Recount a small timing experiment without drawing another random sample.
// Each sequence of n resampled indices has weight one. For an even n the
// sample median is the midpoint of two order statistics, not a single draw.
type Mass = { value: number; count: bigint };
type Distribution = { mass: Mass[]; total: bigint };

function distribution(values: number[]): Distribution {
  const ordered = values.toSorted((a, b) => a - b);
  const n = ordered.length;
  const h = Math.ceil(n / 2);
  const total = BigInt(n) ** BigInt(n);
  const binomial = [1n];
  for (let i = 1; i <= n; i++) binomial.push((binomial[i - 1]! * BigInt(n + 1 - i)) / BigInt(i));
  const counts = new Map<number, bigint>();
  function add(value: number, count: bigint) {
    if (count) counts.set(value, (counts.get(value) ?? 0n) + count);
  }
  // With replacement, there are k choices per draw at or below rank k.
  let previous = 0n;
  const difference = (k: number) => BigInt(k) ** BigInt(h) - BigInt(k - 1) ** BigInt(h);
  for (let k = 1; k <= n; k++) {
    let cumulative = 0n;
    for (let i = h; i <= n; i++)
      cumulative += binomial[i]! * BigInt(k) ** BigInt(i) * BigInt(n - k) ** BigInt(n - i);
    let atRank = cumulative - previous;
    previous = cumulative;
    const left = ordered[k - 1]!;
    if (n % 2 === 0) {
      // A distinct upper rank j requires exactly h elements in each half.
      // Choose their positions, then require a maximum k and a minimum j.
      const lowerWays = binomial[h]! * difference(k);
      for (let j = k + 1; j <= n; j++) {
        const count = lowerWays * difference(n - j + 1);
        atRank -= count;
        add((left + ordered[j - 1]!) / 2, count);
      }
    }
    add(left, atRank);
  }
  return { mass: Array.from(counts, ([value, count]) => ({ value, count })), total };
}

function interval(a: Distribution, b: Distribution) {
  const values = a.mass
    .flatMap((x) => b.mass.map((y) => ({ value: x.value / y.value, count: x.count * y.count })))
    .sort((x, y) => x.value - y.value);
  const total = a.total * b.total;
  let cdf = 0n,
    low: number | undefined;
  for (const entry of values) {
    cdf += entry.count;
    if (cdf * 40n >= total) low ??= entry.value;
    if (cdf * 40n >= 39n * total && low !== undefined) return { low, high: entry.value };
  }
  return undefined;
}

type Estimate = {
  low: number;
  high: number;
  noise: number;
};
export type Recheck = Estimate & {
  method: 'exact-median-bootstrap';
  passesTimeThreshold: boolean;
  agrees: boolean;
  resource?: Estimate & {
    metric: NonNullable<ReturnType<typeof targetMetric>>;
    passesThreshold: boolean;
    agrees: boolean;
  };
};

function estimate({ base, trial, control }: Timing['samples'], runs: number): Estimate | undefined {
  if (
    runs < 3 ||
    runs > 21 ||
    ![base, trial, control].every(
      (a) => Array.isArray(a) && a.length === runs && a.every((x) => Number.isFinite(x) && x > 0),
    )
  )
    return;
  const original = distribution(base);
  const ab = interval(original, distribution(trial));
  const aa = interval(original, distribution(control));
  if (!ab || !aa || ![aa.low, aa.high, ab.low, ab.high].every(Number.isFinite)) return;
  const noise = Math.max(0.005, Math.abs(1 - aa.low), Math.abs(1 - aa.high));
  return { ...ab, noise };
}

// Keep the GPU polling margin in both the PR gate and the separate optimizer recount.
export function exactInterval(t: Timing, metric: 'time' | NonNullable<ReturnType<typeof targetMetric>>) {
  const reading = metric === 'time' ? t : t.resources?.[metric];
  if (!reading?.samples) return;
  const exact = estimate(reading.samples, t.samples.base.length);
  if (!exact) return;
  if (metric === 'gpu') {
    // Older workers did not retain the sampling window.
    const window = t.resources?.gpu?.windowMs;
    if (window == null || !Number.isFinite(window) || window <= 0) return;
    exact.low /= 1 + (2 * window) / Math.min(...reading.samples.trial);
    exact.high *= 1 + (2 * window) / Math.min(...reading.samples.base);
  }
  if ([exact.low, exact.high, 1 / exact.low, 1 / exact.high].every((v) => Number.isFinite(v) && v > 0))
    return exact;
}

// This recount is a sensitivity check on the interval thresholds. Replay,
// sensor quality, hard limits and the worker's verdict remain separate.
export function recheckTime(t: Timing): Recheck | undefined {
  if (!(t.minGain >= 0 && t.minGain < 1) || ![t.noise, t.low].every(Number.isFinite)) return;
  const time = exactInterval(t, 'time');
  if (!time) return;
  const pass = (low: number, jitter: number) => low > Math.max(1 + jitter, 1 / (1 - t.minGain));
  const metric = targetMetric(t);
  if (metric) {
    const reading = t.resources?.[metric];
    const cap = t.maxSlowdown;
    if (
      !reading?.samples ||
      reading.low == null ||
      reading.noise == null ||
      ![reading.low, reading.noise, cap].every(Number.isFinite) ||
      cap == null ||
      cap < 0
    )
      return;
    const resource = exactInterval(t, metric);
    if (!resource) return;
    const threshold = 1 / (1 + cap);
    const passesTimeThreshold = time.low >= threshold;
    const workerPassesTime = t.low >= threshold;
    const passesThreshold = pass(resource.low, resource.noise);
    const agrees = passesThreshold === pass(reading.low, reading.noise);
    return {
      method: 'exact-median-bootstrap',
      ...time,
      passesTimeThreshold,
      resource: { metric, ...resource, passesThreshold, agrees },
      agrees: agrees && passesTimeThreshold === workerPassesTime,
    };
  }
  const passesTimeThreshold = pass(time.low, time.noise);
  return {
    method: 'exact-median-bootstrap',
    ...time,
    passesTimeThreshold,
    agrees: passesTimeThreshold === pass(t.low, t.noise),
  };
}

export function recheckLabel(r: Recheck) {
  const range = (estimate: Estimate) => estimate.low.toFixed(3) + '–' + estimate.high.toFixed(3) + '×';
  const subject = r.resource ? 'time and resource checks' : 'timing checks';
  return (
    'Exact bootstrap · 95% time ratio ' +
    range(r) +
    (r.resource
      ? ' · ' + labels[r.resource.metric] + ' ratio (original/candidate) ' + range(r.resource)
      : '') +
    ' · ' +
    subject +
    (r.agrees ? ' agree' : ' disagree. Collect more runs before relying on this result.')
  );
}
