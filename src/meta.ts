import type { Attempt, Result, SymbolRef, Timing } from './model.js';
export const version = '3.5.0';
export const modes = ['auto', 'native', 'port'] as const;
export const commands = [
  'doctor',
  'languages',
  'init',
  'inspect',
  'scan',
  'context',
  'plan',
  'prepare',
  'verify',
  'go',
  'status',
  'history',
  'diff',
  'report',
  'apply',
  'undo',
] as const;
export function trialName(a: Attempt) {
  if (a.implementation === 'custom') return 'Custom edit · ' + a.choice.language;
  if (a.implementation === 'editor') return 'Editor · ' + a.choice.language;
  if (a.additional?.length) return 'Combined · ' + (a.additional.length + 1) + ' functions';
  return a.choice.rewrite?.title ?? [a.choice.language, a.choice.strategy].filter(Boolean).join(' / ');
}
// Explain the worker's timing rule. Only the worker assigns a verdict.
export function timingThreshold(t: Timing) {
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
