import type { Attempt, Result, SymbolRef, Timing, ReplayCounts } from './model.js';
export const version = '4.0.1';
export const modes = ['auto', 'native', 'port'] as const;
export const commands = [
  'doctor',
  'languages',
  'init',
  'inspect',
  'check',
  'scan',
  'context',
  'plan',
  'prepare',
  'verify',
  'go',
  'optimize',
  'size',
  'resources',
  'leaks',
  'service',
  'guard',
  'investigate',
  'studio',
  'status',
  'history',
  'diff',
  'report',
  'apply',
  'undo',
] as const;
export function replayTitle(adapter?: string) {
  return adapter === 'command' ? 'Command replay' : 'Call replay';
}
export function replayLabel(p: ReplayCounts) {
  const n = p.recorded + p.generated + (p.provided ?? 0);
  if (!p.adapter) return n + ' replayed calls';
  return (
    p.adapter +
    ' · ' +
    (p.provided ? p.provided + ' provided' : p.recorded + ' distinct recorded') +
    ' · ' +
    p.generated +
    ' generated · ' +
    p.skipped +
    ' skipped · ' +
    (p.adapter === 'command' ? 'stdout for each input' : 'return values and argument mutations')
  );
}

export function sensitivity(p: Result['replay']): string[] {
  const origins = { recorded: 'workload', test: 'project test', edge: 'boundary', fuzz: 'generated' };
  return (p?.targets ?? []).flatMap(({ source, counts }) => {
    const mix = counts.witnessMix;
    if (!mix || !counts.mutations?.length) return [];
    return [
      source + ' · ' + counts.witnesses + ' sensitivity checks per error at most',
      [
        mix.recorded + ' workload',
        mix.test + ' from tests',
        mix.edge + ' boundary',
        mix.fuzz + ' generated',
      ].join(' · ') +
        ' (' +
        mix.raised +
        ' raised exceptions)',
      ...counts.mutations.map((m) => {
        const from = m.origin ? ' by a ' + origins[m.origin] + ' case' : '';
        const diff = m.mismatch ? ' · different ' + m.mismatch : '';
        return (
          m.id +
          ' · ' +
          m.kind +
          ' at line ' +
          m.line +
          ' · ' +
          m.status +
          from +
          diff +
          ' · ' +
          m.tried +
          ' tried'
        );
      }),
    ];
  });
}

export function trialName(a: Attempt) {
  if (a.implementation === 'custom') return 'Custom edit · ' + a.choice.language;
  if (a.implementation === 'editor') return 'Editor · ' + a.choice.language;
  if (a.additional?.length) return 'Combined · ' + (a.additional.length + 1) + ' functions';
  return a.choice.rewrite?.title ?? [a.choice.language, a.choice.strategy].filter(Boolean).join(' / ');
}
// Explain the worker's timing rule. Only the worker assigns a verdict.
export function timingThreshold(t: Timing) {
  if (t.goal && t.goal !== 'speed' && t.goal !== 'balanced') return;
  if (!(t.noise > 0 && t.minGain >= 0 && t.minGain < 1 && t.low > 0)) return;
  const noise = 1 + t.noise,
    gain = 1 / (1 - t.minGain);
  return {
    ratio: Math.max(noise, gain),
    basis: noise >= gain ? ('noise' as const) : ('minimum gain' as const),
  };
}
export function uncertainTiming(r?: Result) {
  if (r?.status !== 'inconclusive' || r.reason !== 'gain did not clear noise and minimum gain' || !r.timing)
    return;
  const threshold = timingThreshold(r.timing);
  if (!threshold) return;
  const { low, speedup } = r.timing;
  const display = (value: number) => value.toFixed(3) + '×';
  const boundary =
    display(low) === display(threshold.ratio)
      ? 'The 95% lower bound did not clear the ' + threshold.basis + ' threshold.'
      : '95% lower bound ' +
        display(low) +
        ' · ' +
        threshold.basis +
        ' threshold ' +
        display(threshold.ratio);
  return { message: boundary, promising: speedup > threshold.ratio };
}

export const symbolId = (t: SymbolRef) => t.file + '::' + t.name;
export function protectedSource(file: string) {
  return (
    /(?:Test|Tests|Spec)\.\w+$/.test(file) ||
    /(^|\/)(?:__tests__|tests?|specs?|fixtures?|\.github|\.git|vendor|node_modules|\.venv|target|dist|build)(?:\/|$)|(^|[\/._-])(?:test|spec)(?:[._-]|$)|(?:^|\/)(?:fast\.toml|fast-targets\.json|Cargo\.toml|package\.json|go\.mod|Makefile|CMakeLists\.txt|.*lock(?:\.json)?)$/i.test(
      file,
    )
  );
}
