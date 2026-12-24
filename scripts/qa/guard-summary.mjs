#!/usr/bin/env node
// Render only selected numbers, verdicts and resolved IDs. A CLI response may
// also contain credentials in argv, untrusted commit messages or filenames.
import { createReadStream } from 'node:fs';

// Keep the formatter standalone. Only these units and labels reach Markdown.
const goals = {
  memory: { label: 'Peak memory', unit: 'bytes' },
  cpu: { label: 'CPU time', unit: 'seconds' },
  gpu: { label: 'GPU engine time', unit: 'milliseconds' },
  vram: { label: 'Video memory', unit: 'bytes' },
};
// The tip takes the most severe verdict. Midpoints use the tracked metric.
const verdicts = ['regression', 'inconclusive', 'pass'];

function requireValid(value) {
  if (!value) throw new Error('Invalid comparison');
}
function revision(id) {
  requireValid(typeof id === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id));
  return '`' + id.slice(0, 12) + '`';
}
function percent(n, signed = false) {
  requireValid(typeof n === 'number' && Number.isFinite(n * 100));
  return (signed && n > 0 ? '+' : '') + +(n * 100).toFixed(2) + '%';
}
function ms(value) {
  requireValid(Number.isFinite(value * 1000));
  return (value * 1000).toFixed(2);
}
function quantity(value, unit) {
  if (unit === 'seconds') return value < 1 ? (value * 1000).toFixed(1) + ' ms' : value.toFixed(3) + ' s';
  if (unit === 'milliseconds') return value.toFixed(2) + ' ms';
  if (value < 1024) return value.toFixed(0) + ' B';
  if (value < 2 ** 20) return (value / 1024).toFixed(1) + ' KiB';
  if (value < 2 ** 30) return (value / 2 ** 20).toFixed(1) + ' MiB';
  return (value / 2 ** 30).toFixed(2) + ' GiB';
}
function measurements(c, status, format, missing = '—') {
  if (c.change === undefined) {
    requireValid(status === 'mismatch' || status === 'inconclusive');
    requireValid([c.before, c.after, c.low, c.high, c.noise].every((v) => v === undefined));
    return missing + ' | — | — | — | — |';
  }
  const n = c.runs === undefined ? c.samples?.base?.length : c.runs;
  requireValid(Number.isInteger(n) && n >= 3 && n <= 100);
  if (c.samples !== undefined) {
    for (const list of [c.samples.base, c.samples.trial, c.samples.control])
      requireValid(
        Array.isArray(list) && list.length === n && list.every((v) => Number.isFinite(v) && v > 0),
      );
  }
  requireValid([c.before, c.after, c.noise].every((v) => Number.isFinite(v) && v > 0));
  requireValid(c.low <= c.high && c.low >= -1 && c.change >= -1 && status !== 'mismatch');
  return (
    [
      format(c.before) + ' → ' + format(c.after),
      percent(c.change, true),
      percent(c.low, true) + ' to ' + percent(c.high, true),
      percent(c.noise),
      n,
    ].join(' | ') + ' |'
  );
}
function row(c, working, goal, tracked) {
  const label = working ? 'WORKTREE' : revision(c.candidate);
  requireValid(verdicts.includes(c.status) || c.status === 'mismatch');
  const prefix = '| ' + label + ' | ' + c.status + ' | ';
  const { elapsedStatus, resource } = c;
  if (!goal) {
    requireValid(elapsedStatus === undefined && resource === undefined);
    return prefix + measurements(c, c.status, ms);
  }
  // Mismatches and skipped comparisons have no separate metric verdicts.
  if (resource === undefined) {
    requireValid(c.change === undefined && elapsedStatus === undefined);
    return prefix + '— | — | ' + measurements(c, c.status, ms);
  }
  const { unit, label: name } = goals[goal];
  requireValid(verdicts.includes(elapsedStatus));
  requireValid(resource.goal === goal && resource.unit === unit && verdicts.includes(resource.status));
  const expected = tracked
    ? tracked === 'speed'
      ? elapsedStatus
      : resource.status
    : verdicts.find((s) => s === elapsedStatus || s === resource.status);
  requireValid(c.status === expected);
  requireValid(resource.samples === undefined);
  if (resource.change === undefined) requireValid(resource.runs === undefined);
  else requireValid(resource.runs === (c.runs ?? c.samples?.base?.length));
  const elapsed = measurements(c, elapsedStatus, (v) => ms(v) + ' ms', 'Unavailable');
  const values = measurements(resource, resource.status, (v) => quantity(v, unit), 'Unavailable');
  return [
    `${prefix}Elapsed time | ${elapsedStatus} | ${elapsed}`,
    `${prefix}${name} | ${resource.status} | ${values}`,
  ].join('\n');
}
function markdown({ schema, action, regression: r }) {
  requireValid(schema === 1 && ['guard', 'investigate'].includes(action));
  requireValid(Array.isArray(r.comparisons) && r.comparisons.length <= (action === 'guard' ? 1 : 32));
  const [tip] = r.comparisons;
  requireValid(tip.status === r.status && tip.candidate === r.candidate && r.slowdown >= 0);
  const { goal, growth, metric } = r;
  if (goal === undefined) requireValid(growth === undefined && metric === undefined);
  else {
    requireValid(typeof goal === 'string' && Object.hasOwn(goals, goal) && growth >= 0);
    if (metric !== undefined || r.range) {
      requireValid(r.status === 'regression');
      requireValid(metric === (tip.resource?.status === 'regression' ? goal : 'speed'));
    }
  }
  const rows = r.comparisons.map((c, i) =>
    row(c, action === 'guard' && c.candidate === 'WORKTREE', goal, i ? metric : undefined),
  );
  const lines = [
    '### Fast Anything · ' + action,
    '',
    '**' +
      r.status.toUpperCase() +
      '** against ' +
      revision(r.baseline) +
      ' · maximum slowdown ' +
      percent(r.slowdown) +
      (goal ? ' · ' + goals[goal].label + ' maximum growth ' + percent(growth) : ''),
    ...(r.range && metric
      ? ['', 'Tracking ' + (metric === 'speed' ? 'elapsed time' : goals[metric].label) + ' across commits.']
      : []),
    '',
    goal
      ? '| Candidate | Verdict | Metric | Status | Median | Change | 95% interval | Noise | Runs per side |'
      : '| Candidate | Verdict | Median ms | Change | 95% interval | Noise | Runs per side |',
    goal ? '|---|---|---|---|---:|---:|---:|---:|---:|' : '|---|---|---:|---:|---:|---:|---:|',
    ...rows,
  ];
  if (r.dependencies === 'current') lines.push('', 'Both sides use current local dependencies.');
  if (r.comparisons.some((c) => c.issue === 'dependencies'))
    lines.push('', 'Dependency declarations differ or could not be compared. Timing skipped.');
  if (r.comparisons.some((c) => c.issue === 'baseline'))
    lines.push('', 'The baseline varied between runs.');
  if (r.comparisons.some((c) => c.issue === 'execution'))
    lines.push('', 'An intermediate revision could not be prepared or run.');
  if (tip.mirroredCrlf > 0) lines.push('', 'Clean CRLF checkout bytes were matched in the reference.');
  if (r.range) {
    const { good, bad, commits } = r.range;
    requireValid(action === 'investigate' && r.status === 'regression');
    requireValid(Number.isInteger(commits) && commits >= 1 && commits <= 10000);
    requireValid(!r.culprit || (commits === 1 && r.culprit === bad));
    lines.push(
      '',
      r.culprit
        ? 'Likely introducing commit ' + revision(bad)
        : 'Search incomplete. Remaining range ' +
            revision(good) +
            ' … ' +
            revision(bad) +
            ' (' +
            commits +
            ' commits).',
    );
  }
  return lines.join('\n');
}

try {
  requireValid(process.argv.length <= 3);
  const input = process.argv[2] ? createReadStream(process.argv[2]) : process.stdin;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    requireValid(bytes <= 1024 * 1024);
    chunks.push(chunk);
  }
  console.log(
    markdown(
      JSON.parse(
        Buffer.concat(chunks)
          .toString('utf8')
          .replace(/^\uFEFF/, ''),
      ),
    ),
  );
} catch {
  // Avoid displaying parser context, file paths or any part of a failed run.
  console.error('Expected one guard or investigate JSON response of at most 1 MiB.');
  process.exitCode = 1;
}
