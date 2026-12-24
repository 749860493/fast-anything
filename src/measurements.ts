import type { Timing } from './model.js';
export const labels = {
  memory: 'Peak memory',
  resident: 'Peak RAM (direct)',
  cpu: 'CPU time',
  gpu: 'GPU engine time',
  vram: 'Video memory',
  read: 'Read I/O',
  write: 'Write I/O',
} as const;
export type Metric = keyof typeof labels;
export const memoryScope =
  'Peak RAM is the working set of the direct process only. Memory limits use committed memory across the Windows job, including children.';
type Unit = 'seconds' | 'milliseconds' | 'bytes';
type Measurement = { unit: Unit; median: number; samples: number[] };
type Delta = {
  unit: Unit;
  windowMs?: number;
  before: number;
  after: number;
  ratio: number | null;
  saving: number | null;
  low: number | null;
  high: number | null;
  noise: number | null;
  samples: { base: number[]; trial: number[]; control: number[] };
};
export type Comparison = Partial<Record<Metric, Delta | null>>;
export type ResourceReport = {
  limits?: import('./limits.js').LimitReport;
  runs: number;
  seconds: number;
  samples: number[];
  outputChecked: true;
  metrics: Partial<Record<Metric, Measurement | null>>;
  directGpu?: {
    scope: 'direct-process-only';
    processCounts: (number | null)[];
    gpu: Measurement | null;
    vram: Measurement | null;
  };
  scope: { cpu: string; memory: string; resident?: string | null; gpu: string; io?: string | null };
};

export function quantity(n: number, unit: Unit) {
  if (unit === 'seconds') return n < 1 ? (1000 * n).toFixed(1) + ' ms' : n.toFixed(3) + ' s';
  if (unit === 'milliseconds') return n.toFixed(2) + ' ms';
  const size = Math.abs(n);
  return size < 1024
    ? n.toFixed(0) + ' B'
    : size < 2 ** 20
      ? (n / 1024).toFixed(1) + ' KiB'
      : size < 2 ** 30
        ? (n / 2 ** 20).toFixed(1) + ' MiB'
        : (n / 2 ** 30).toFixed(2) + ' GiB';
}

export function renderResources(r: ResourceReport) {
  const lines = [
    'Same output across ' + r.runs + ' runs · median elapsed ' + quantity(r.seconds, 'seconds'),
  ];
  for (const key of Object.keys(labels) as Metric[]) {
    const m = r.metrics[key];
    if (m) lines.push(labels[key] + '   ' + quantity(m.median, m.unit));
  }
  if (r.metrics.resident) lines.push(memoryScope);
  if (r.directGpu) {
    lines.push(
      'GPU diagnostics · direct process only. Excludes child processes and cannot verify savings.',
    );
    for (const key of ['gpu', 'vram'] as const) {
      const m = r.directGpu[key];
      if (m) lines.push(labels[key] + '   ' + quantity(m.median, m.unit));
    }
  } else if (!r.metrics.gpu && !r.metrics.vram) lines.push('GPU readings unavailable for this command.');
  else lines.push('Graphics readings are sampled only on the process launched directly.');
  if (r.scope.io) lines.push(r.scope.io);
  return lines.join('\n');
}

export function targetMetric(t?: Timing) {
  const name = t?.goal;
  if (!name || name === 'speed' || name === 'balanced') return;
  return name;
}
export function measuredRows(t?: Timing) {
  const goal = targetMetric(t);
  const keys = Object.keys(labels) as Metric[];
  return keys
    .sort((a, b) => Number(b === goal) - Number(a === goal))
    .flatMap((key) => {
      const v = t?.resources?.[key];
      if (!v) return [];
      const amount = v.saving;
      const change =
        amount == null
          ? '—'
          : Math.abs(amount) < 0.0005
            ? 'unchanged'
            : (Math.abs(amount) * 100).toFixed(1) + '% ' + (amount > 0 ? 'less' : 'more');
      return [
        {
          key,
          selected: key === goal,
          label: labels[key],
          before: quantity(v.before, v.unit),
          after: quantity(v.after, v.unit),
          change,
        },
      ];
    });
}
export function benefit(t?: Timing) {
  const row = measuredRows(t).find((r) => r.selected);
  return row
    ? row.change + ' ' + row.label.toLowerCase().replace(/^cpu/, 'CPU').replace(/^gpu/, 'GPU')
    : undefined;
}
