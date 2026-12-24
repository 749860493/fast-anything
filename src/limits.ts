import type { Timing, Result } from './model.js';
import { labels, quantity, type Metric, type ResourceReport } from './measurements.js';

// Hard limits apply to every observed run, independently of the median-based
// performance comparison. These are acceptance criteria, not OS quotas.
export const limitKeys = {
  maxTime: 'elapsed',
  maxMemory: 'memory',
  maxCpu: 'cpu',
  maxGpu: 'gpu',
  maxVram: 'vram',
  maxRead: 'read',
  maxWrite: 'write',
} as const;
type Key = keyof typeof limitKeys;
type Measure = (typeof limitKeys)[Key];
export type Caps = Partial<Record<Key, string>>;
const keys = Object.keys(limitKeys) as Key[];
export const limitFlag = (key: Key) => key.replace(/[A-Z]/, (s) => '-' + s.toLowerCase());
export const limitFlags = keys.map(limitFlag);
const units = {
  B: 1,
  KB: 1000,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KiB: 1024,
  MiB: 2 ** 20,
  GiB: 2 ** 30,
  TiB: 2 ** 40,
};
type Unit = 'seconds' | 'milliseconds' | 'bytes';
type Check = {
  metric: Measure;
  requested: string;
  limit: number;
  unit: Unit;
  observedMax: number | null;
  runs: number;
  above: number | null;
  status: 'pass' | 'exceeded' | 'unavailable';
};
export type LimitReport = {
  rule: 'every-run';
  status: 'pass' | 'exceeded' | 'inconclusive';
  checks: Check[];
};

export function parseLimit(key: Key, value: string): { limit: number; unit: Unit } {
  const name = limitKeys[key];
  const duration = name === 'elapsed' || name === 'cpu' || name === 'gpu';
  const unit = !duration ? 'bytes' : name === 'gpu' ? 'milliseconds' : 'seconds';
  const match = /^(\d{1,16})(?:\.(\d{1,9}))?([a-zA-Z]+)$/.exec(value);
  if (match) {
    const [, n, frac = '', suffix] = match;
    const den = 10n ** BigInt(frac.length);
    const count = BigInt(n! + frac);
    if (duration && (suffix === 'ms' || suffix === 's')) {
      // Convert through a decimal string to avoid a double rounding at the boundary.
      const power = (suffix === 'ms' ? -3 : 0) + (unit === 'milliseconds' ? 3 : 0) - frac.length;
      const limit = Number(String(count) + 'e' + power);
      if (limit <= Number.MAX_SAFE_INTEGER) return { limit, unit };
    }
    if (!duration && Object.hasOwn(units, suffix!)) {
      // Counters have whole-byte resolution. Round the allowed amount down.
      const limit = Number((count * BigInt(units[suffix as keyof typeof units])) / den);
      if (Number.isSafeInteger(limit)) return { limit, unit };
    }
  }
  throw new Error(
    'Use a nonnegative amount with units for --' +
      limitFlag(key) +
      (duration ? ', e.g. 250ms or 1.5s.' : ', e.g. 512MiB or 1GB. Use B for exact bytes.'),
  );
}

export function caps(o: Caps): Caps {
  const out: Caps = {};
  for (const key of keys) {
    const v = o[key];
    if (v !== undefined) {
      parseLimit(key, v);
      out[key] = v;
    }
  }
  return out;
}

// Hardware counters are opt-in. A secondary axis or a hard ceiling requires
// the same counters as a primary graphics goal, without changing that goal.
export function needsGraphics(limits: Caps, axes: readonly string[] = []) {
  return (
    limits.maxGpu !== undefined ||
    limits.maxVram !== undefined ||
    axes.some((axis) => axis === 'gpu' || axis === 'vram')
  );
}
export function sameCaps(a: Caps, b: Caps) {
  return keys.every((k) => {
    const x = a[k],
      y = b[k];
    if (x === undefined || y === undefined) return x === y;
    try {
      return parseLimit(k, x).limit === parseLimit(k, y).limit;
    } catch {
      return false;
    }
  });
}

function evaluate(
  spec: Caps,
  elapsed: number[],
  runs: number,
  read: (key: Metric) => { unit: Unit; samples: number[] } | undefined | null,
): LimitReport | undefined {
  const checks: Check[] = [];
  for (const key of keys) {
    const requested = spec[key];
    if (requested === undefined) continue;
    const metric = limitKeys[key],
      { unit, limit } = parseLimit(key, requested);
    const data = metric === 'elapsed' ? { samples: elapsed, unit: 'seconds' } : read(metric);
    const values = data?.samples;
    const complete =
      data?.unit === unit &&
      Array.isArray(values) &&
      runs > 0 &&
      values.length === runs &&
      Array.from(values).every(
        (v) => Number.isFinite(v) && v >= 0 && (unit !== 'bytes' || Number.isSafeInteger(v)),
      );
    const above = complete ? values.filter((v) => v > limit).length : null;
    checks.push({
      metric,
      unit,
      requested,
      limit,
      runs,
      above,
      observedMax: complete ? Math.max(...values) : null,
      status: above === null ? 'unavailable' : above ? 'exceeded' : 'pass',
    });
  }
  if (!checks.length) return;
  return {
    rule: 'every-run',
    status: checks.some((c) => c.status === 'exceeded')
      ? 'exceeded'
      : checks.some((c) => c.status === 'unavailable')
        ? 'inconclusive'
        : 'pass',
    checks,
  };
}

export function resourceLimits(spec: Caps, r: ResourceReport) {
  // Partial direct-process graphics diagnostics never satisfy a project limit.
  return evaluate(spec, r.samples, r.runs, (key) => r.metrics[key]);
}

export function trialLimits(spec: Caps, t: Timing) {
  if (sameCaps(spec, {})) return;
  return evaluate(spec, t.samples.trial, t.samples.trial.length, (key) => {
    const d = t.resources?.[key];
    return d && { unit: d.unit, samples: d.samples.trial };
  });
}
export function limitTitle(c: Check) {
  return c.metric === 'elapsed' ? 'Elapsed time' : labels[c.metric];
}
export function limitText(c: Check) {
  const name = limitTitle(c);
  if (c.observedMax === null)
    return name + ' · ' + c.requested + ' limit unverified. Missing complete readings.';
  const verdict = c.above
    ? c.above + ' of ' + c.runs + ' runs above limit'
    : 'all ' + c.runs + ' runs within limit';
  const actual = quantity(c.observedMax, c.unit);
  const precise =
    c.above && actual === quantity(c.limit, c.unit) ? ' (' + c.observedMax + ' ' + c.unit + ')' : '';
  return name + ' · max ' + actual + precise + ' · ' + c.requested + ' limit · ' + verdict;
}
export function limitSummary(r: LimitReport) {
  const first =
    r.checks.find((c) => c.status === 'exceeded') ?? r.checks.find((c) => c.status === 'unavailable');
  if (first) return limitText(first);
  return 'Every measured run stayed within all requested limits.';
}

export function enforceLimits(spec: Caps, result: Result) {
  if (!result.timing) return;
  const report = trialLimits(spec, result.timing);
  if (!report) return;
  result.timing.limits = report;
  if (report.status === 'pass' || result.status === 'rejected') return;
  if (report.status === 'exceeded' || result.status === 'keep') {
    result.status = report.status === 'exceeded' ? 'rejected' : 'inconclusive';
    result.reason = limitSummary(report);
  }
}
