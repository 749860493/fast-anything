import { labels, quantity } from './measurements.js';
import type { Attempt, Search } from './model.js';
import type { Axis, Tradeoffs } from './tradeoffs.js';

// Keep this language consistent in JSON, the terminal and both offline reports.
// Measurements describe recorded medians. The score is a separate ranking aid.
export type Decision = {
  kind: 'preferred' | 'tie' | 'unclear' | 'empty';
  headline: string;
  measurements: string[];
  details: string[];
  method?: string;
  stop?: string;
};

export const axisLabels: Record<Axis, string> = {
  speed: 'Elapsed time',
  memory: labels.memory,
  cpu: labels.cpu,
  gpu: labels.gpu,
  vram: labels.vram,
};
const safeId = (id: string) => /^[a-z0-9-]{1,48}$/i.test(id);
function idList(ids: readonly string[]) {
  const short = ids.filter(safeId).slice(0, 3);
  const rest = ids.length - short.length;
  return short.length && rest ? `${short.join(', ')} and ${rest} more` : short.join(', ');
}

function median(xs?: readonly number[]) {
  if (!xs || xs.length < 3 || xs.length > 100 || !Array.from(xs).every((n) => Number.isFinite(n) && n > 0))
    return;
  const s = [...xs].sort((a, b) => a - b),
    mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : s[mid - 1]! / 2 + s[mid]! / 2;
}

export function measuredChange(attempt: Attempt | undefined, axis: Axis) {
  const t = attempt?.result?.timing;
  const reading =
    axis === 'speed' ? t && { unit: 'seconds' as const, samples: t.samples } : t?.resources?.[axis];
  if (!reading) return;
  const { base, trial } = reading.samples ?? {};
  const before = median(base),
    after = median(trial);
  if (!before || !after || base?.length !== trial?.length) return;
  const percent = Math.abs(1 - after / before) * 100;
  if (!Number.isFinite(percent)) return;
  const amount =
    percent < 0.1
      ? 'under 0.1%'
      : after < before && percent > 99.9
        ? 'over 99.9%'
        : percent.toFixed(1) + '%';
  const change = before === after ? 'unchanged' : amount + (after < before ? ' less' : ' more');
  let left = quantity(before, reading.unit),
    right = quantity(after, reading.unit);
  if (left === right && before !== after) {
    const unit = reading.unit === 'seconds' ? ' s' : reading.unit === 'milliseconds' ? ' ms' : ' B';
    left = String(before) + unit;
    right = String(after) + unit;
  }
  return `${axisLabels[axis]} ${left} → ${right} (${change})`;
}

export function stopNote(search?: Pick<Search, 'stop' | 'tried' | 'available'>) {
  if (!search) return;
  const { stop, tried, available } = search;
  const lead = {
    budget: 'Time budget reached',
    limit: 'Trial limit reached',
    cancelled: 'Search interrupted',
    running: 'Search in progress',
    exhausted: '',
    'needs-edit': '',
  }[stop];
  if (!lead) return;
  if (!Number.isInteger(available) || !Number.isInteger(tried) || tried < 0 || tried >= available)
    return lead + '.';
  return `${lead}. Tried ${tried} of ${available} options. The remaining options could change the result.`;
}

export function explainTradeoffs(
  t: Tradeoffs,
  attempts: readonly Attempt[] = [],
  search?: Search,
): Decision {
  const byId = new Map<string, Attempt | undefined>();
  for (const a of attempts) byId.set(a.id, byId.has(a.id) ? undefined : a);
  const axes = t.axes.filter((axis) => Object.hasOwn(axisLabels, axis));
  const names = axes.map((axis) => axisLabels[axis]).join(' · ');
  const [lead] = t.frontier;
  const best = lead?.id === t.preferred && lead && safeId(lead.id) ? lead : undefined;
  const tied = lead ? t.frontier.filter((row) => row.score === lead.score) : [];
  const measurements: string[] = [],
    details: string[] = [];
  let kind: Decision['kind'] = 'empty';
  let headline = t.excluded.length
    ? 'No patch has reliable readings for all selected goals.'
    : 'No verified patch to compare yet.';
  if (lead) {
    if (best) {
      kind = 'preferred';
      headline =
        attempts.length === 1
          ? best.id + ' passed the combined threshold.'
          : best.id + ' ranks first across the selected goals.';
    } else if (tied.length > 1 && lead.score > 1) {
      kind = 'tie';
      const ids = idList(tied.map((c) => c.id));
      headline =
        'No patch selected. ' + (ids ? ids + ' tied for first place.' : 'The top scores are tied.');
    } else {
      kind = 'unclear';
      headline = 'No patch selected. The measurements show no clear overall gain.';
    }
    const shown = kind === 'tie' ? tied.slice(0, 2) : [lead];
    for (const row of shown) {
      if (!safeId(row.id)) continue;
      for (const axis of axes) {
        const change = measuredChange(byId.get(row.id), axis);
        if (change) measurements.push((best ? '' : row.id + ' · ') + change);
      }
    }
    if (t.rivals?.length && best) {
      const ids = idList(t.rivals);
      details.push(
        (ids ? ids + ' could also rank first. ' : 'Other patches are close. ') +
          'Repeat the comparison to separate close results.',
      );
    }
    if (best)
      for (const other of t.frontier.slice(1, 3)) {
        const stronger = axes.filter((axis) => (other.ratios[axis] ?? 0) > (best.ratios[axis] ?? 0));
        if (stronger.length && safeId(other.id))
          details.push(
            other.id + ' scored higher on ' + stronger.map((axis) => axisLabels[axis]).join(', ') + '.',
          );
      }
    if (shown.some((r) => axes.some((axis) => (r.ratios[axis] ?? Infinity) <= 1)))
      details.push(
        'A lower median can fall within normal variation. Review each measurement before applying a patch.',
      );
  }
  if (t.excluded.length) {
    const ids = idList(t.excluded);
    const missing = axes.filter((axis) =>
      t.excluded.some((id) => {
        const timing = byId.get(id)?.result?.timing;
        return timing && axis !== 'speed' && !timing.resources?.[axis];
      }),
    );
    const count = t.excluded.length + ' ' + (t.excluded.length === 1 ? 'patch' : 'patches');
    details.push(
      'Excluded ' +
        count +
        (ids ? ' (' + ids + ')' : '') +
        '. ' +
        (missing.length
          ? 'Missing readings for ' + missing.map((axis) => axisLabels[axis]).join(', ') + '.'
          : 'Each goal needs complete, comparable runs. Check measurement duration and support.'),
    );
  }
  const method = lead
    ? 'Each goal has equal weight. The score uses the geometric mean of conservative before/after ratios. Gains within control noise earn no credit. A single leader above 1 is required.'
    : names
      ? 'Selected goals · ' + names
      : undefined;
  return { kind, headline, measurements, details, method, stop: stopNote(search) };
}
