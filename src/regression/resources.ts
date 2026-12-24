import type { Timing } from '../model.js';
import { labels } from '../measurements.js';

export const units = { memory: 'bytes', cpu: 'seconds', gpu: 'milliseconds', vram: 'bytes' } as const;
export type ResourceGoal = keyof typeof units;
export type Metric = 'speed' | ResourceGoal;
export type Verdict = 'pass' | 'regression' | 'inconclusive';
export type ResourceSummary = {
  goal: ResourceGoal;
  unit: (typeof units)[ResourceGoal];
  status: Verdict;
  reason: string;
  before?: number;
  after?: number;
  change?: number;
  low?: number;
  high?: number;
  noise?: number;
  runs?: number;
};

export function resourceGoal(
  goal: string | undefined,
  growth: number | undefined,
): ResourceGoal | undefined {
  if (goal === undefined || goal === 'speed') {
    if (growth !== undefined) throw new Error('Use --max-growth with --goal memory, cpu, gpu or vram.');
    return;
  }
  if (!Object.hasOwn(units, goal))
    throw new Error('Choose speed, memory, cpu, gpu or vram for a Git comparison.');
  if (growth !== undefined && (!Number.isFinite(growth) || growth < 0))
    throw new Error('Expected a finite nonnegative --max-growth.');
  return goal as ResourceGoal;
}

// Worker intervals are reference / candidate. Compare the reciprocal ratios
// directly, before subtracting 1, to avoid rounding a boundary into a failure.
export function intervalStatus(low: number, high: number, noise: number, limit: number): Verdict {
  if (1 / high > 1 + Math.max(limit, noise)) return 'regression';
  if (1 / low <= 1 + limit && (noise <= limit || low > 1 + noise)) return 'pass';
  return 'inconclusive';
}

function median(values: number[]) {
  const ordered = [...values].sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? ordered[mid]! : ordered[mid - 1]! / 2 + ordered[mid]! / 2;
}

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const close = (x: number, y: number) =>
  Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= 1e-10 * Math.max(Math.abs(x), Math.abs(y));

export function judgeResource(t: Timing, goal: ResourceGoal, growth: number): ResourceSummary {
  return t.goal === undefined || t.goal === goal
    ? judgeCapturedResource(t, goal, growth)
    : missingResource(goal);
}

// A pull request can put several independent limits on the same interleaved runs.
// Ordinary single-goal guards still require a matching worker goal above.
function missingResource(goal: ResourceGoal): ResourceSummary {
  const hint = goal === 'gpu' || goal === 'vram' ? ' Run the GPU executable directly for longer.' : '';
  return {
    goal,
    unit: units[goal],
    status: 'inconclusive',
    reason: labels[goal] + ' readings unavailable.' + hint,
  };
}
export function judgeCapturedResource(t: Timing, goal: ResourceGoal, growth: number): ResourceSummary {
  const label = labels[goal],
    unit = units[goal];
  const unknown = (reason: string): ResourceSummary => ({ goal, unit, status: 'inconclusive', reason });
  const data = t.resources?.[goal];
  if (!data) return missingResource(goal);
  const { before, after, low, high, noise, samples, ratio } = data;
  const runs = t.samples?.base?.length ?? 0;
  if (
    data.unit !== unit ||
    !positive(low) ||
    !positive(high) ||
    high < low ||
    !positive(1 / low) ||
    !positive(noise) ||
    !positive(before) ||
    !positive(after) ||
    !positive(ratio) ||
    !close(ratio, after / before) ||
    (before / after < low && !close(before / after, low)) ||
    (before / after > high && !close(before / after, high)) ||
    data.saving === null ||
    !close(data.saving, 1 - ratio) ||
    runs < 3 ||
    runs > 100 ||
    !samples ||
    ![samples.base, samples.trial, samples.control].every(
      (row) => Array.isArray(row) && row.length === runs && Array.from(row).every(positive),
    ) ||
    !close(before, median(samples.base)) ||
    !close(after, median(samples.trial))
  ) {
    return unknown(label + ' needs complete, consistent measurements for all three groups.');
  }

  // Very short samples can be dominated by a single scheduler or GPU timer tick.
  const floor = goal === 'cpu' ? 0.05 : goal === 'gpu' ? 5 : 0;
  if (Math.min(before, after, median(samples.control)) < floor)
    return unknown(label + ' is too brief to judge. Repeat more work within each run.');

  const status = intervalStatus(low, high, noise, growth);
  const reason =
    status === 'regression'
      ? label + ' growth exceeds both the limit and control noise.'
      : status === 'pass'
        ? label + ' is within the growth limit.'
        : label + ' has an uncertain interval or excessive control noise. Retry with more runs.';
  return {
    goal,
    unit,
    status,
    reason,
    before,
    after,
    change: after / before - 1,
    low: 1 / high - 1,
    high: 1 / low - 1,
    noise,
    runs,
  };
}
