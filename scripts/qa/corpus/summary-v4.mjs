// Produce the comparison from individual observations. Never average scan
// times of unrelated workloads, fill missing rounds or drop a slow project.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { command, dir, hash } from './checkout.mjs';
import { median } from './measure.mjs';

const series = ['v3', 'v4-cold', 'v4-warm'];
const pinned = JSON.parse(readFileSync(join(dir, 'revisions.json'), 'utf8'));
const change = (time, original) => 100 * (1 - time / original);
const pct = (n) => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
const time = (ms) => (ms / 1000).toFixed(3);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const digest = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const text = (s) => typeof s === 'string' && s.trim() !== '' && !/[\x00-\x1f\x7f]/.test(s);
const stamp = (value) =>
  typeof value === 'string' &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

function valid(ok, message) {
  if (!ok) throw new Error(message);
}

function checkHeader(report) {
  valid(
    report?.schema === 1 &&
      stamp(report.started) &&
      stamp(report.completed) &&
      Date.parse(report.completed) > Date.parse(report.started),
    'Missing or incomplete comparison',
  );
  const { rounds, modes, projects, builds } = report.meta ?? {};
  valid(Number.isInteger(rounds) && rounds > 0 && rounds <= 10, 'Invalid round count');
  valid(
    [['quick'], ['full'], ['full', 'quick']].some((m) => equal(modes, m)),
    'Invalid modes',
  );
  // The runner selects a subset in manifest order, regardless of CLI argument order.
  valid(
    Array.isArray(projects) && projects.length > 0 && projects.length <= pinned.length,
    'Invalid project list',
  );
  const tasks = pinned.filter((task) => projects.includes(task.id));
  valid(
    equal(
      projects,
      tasks.map((task) => task.id),
    ) &&
      Array.isArray(report.results) &&
      report.results.length === tasks.length,
    'Incomplete or inconsistent project list',
  );
  for (const major of [3, 4]) {
    const build = builds?.['v' + major];
    valid(
      text(build?.version) &&
        build.version.startsWith(major + '.') &&
        /^[34]\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(build.version) &&
        digest(build.coordinator) &&
        digest(build.worker),
      'Invalid scanner fingerprint',
    );
  }
  return tasks;
}

function source(symbol) {
  const file = symbol?.file;
  return (
    text(file) &&
    !/[:\\]/.test(file) &&
    !/^fa-workload\.(py|mjs)$/.test(file) &&
    file.split('/').every((part) => !['', '.', '..', '.git', 'node_modules'].includes(part)) &&
    count(symbol.line) &&
    symbol.line > 0 &&
    text(symbol.name)
  );
}

function checkPlan(s, label) {
  valid(
    s.top === null ||
      (source(s.top) &&
        !/^[<(]/.test(s.top.name) &&
        Number.isFinite(s.top.selfShare) &&
        s.top.selfShare >= 0 &&
        s.top.selfShare <= 1),
    'Invalid attribution ' + label,
  );
  valid(
    Array.isArray(s.rules) && s.rules.every((r, i) => text(r) && (!i || r > s.rules[i - 1])),
    'Invalid rewrite list ' + label,
  );
  const f = s.focus;
  valid(
    f === null ||
      (source(f) &&
        text(f.strategy) &&
        typeof f.automatic === 'boolean' &&
        (f.automatic ? s.rules.includes(f.rule) : f.rule === undefined)),
    'Invalid plan ' + label,
  );
}

function checkIndex(s, cold, label) {
  if (s.kind === 'v3') {
    valid(s.index === undefined && s.phases === undefined, 'Unexpected V4 data ' + label);
    return;
  }
  const { snapshotMs, workerMs, analysisMs } = s.phases ?? {};
  // Each phase and the outer elapsed time are rounded independently to ms.
  valid(
    [snapshotMs, workerMs, analysisMs].every(count) && snapshotMs + workerMs + analysisMs <= s.ms + 2,
    'Impossible phase timings ' + label,
  );
  const { cache, parsed, reused, removed, seconds } = s.index ?? {};
  valid(
    cache === s.kind.slice(3) &&
      count(parsed) &&
      count(reused) &&
      removed === 0 &&
      parsed + reused === s.indexed &&
      Number.isFinite(seconds) &&
      seconds >= 0 &&
      seconds * 1000 <= workerMs + 0.5,
    'Invalid source map ' + label,
  );
  // A second quick profile may see a different set of files. A full scan of
  // the same unchanged tree must reuse the whole map from this round.
  valid(
    cold === undefined
      ? reused === 0
      : reused <= cold.indexed && (s.version === 'quick' || (parsed === 0 && reused === cold.indexed)),
    'Inconsistent cache reuse ' + label,
  );
}

function checkProject(row, task, position, { modes, rounds }) {
  const { expected, ...metadata } = task;
  valid(
    Object.keys(metadata).every((key) => row?.[key] === metadata[key]) && equal(row.argv, command(task)),
    'Unexpected project or revision ' + task.id,
  );
  const driver =
    readFileSync(join(dir, 'drivers', task.id + (task.lang === 'py' ? '.py' : '.mjs')), 'utf8')
      .replaceAll('\r\n', '\n')
      .trimEnd() + '\n';
  valid(
    row.workloadSha256 === hash(driver) && row.stdoutSha256 === hash(expected),
    'Changed fixture for ' + task.id,
  );
  valid(
    Array.isArray(row.samples) && row.samples.length === series.length * rounds * modes.length,
    'Wrong number of samples for ' + task.id,
  );
  let next = 0;
  for (let round = 1; round <= rounds; round++) {
    // Match the acquisition protocol, including the position of V3.
    const kinds = ['v4-cold', 'v4-warm'];
    kinds.splice((position + round - 1) % 3, 0, 'v3');
    for (const mode of (position + round) % 2 ? modes.toReversed() : modes) {
      let cold;
      for (const kind of kinds) {
        const s = row.samples[next++];
        // Build diagnostics only from manifest IDs and validated schedule values.
        const label = [task.id, mode, kind, round].join('/');
        valid(
          s?.version === mode && s.kind === kind && s.round === round,
          'Missing, duplicate or out of order sample ' + label,
        );
        valid(
          s.failed === undefined &&
            s.cacheMismatch === undefined &&
            s.output === true &&
            s.planOk === true &&
            count(s.ms) &&
            s.ms > 0 &&
            count(s.indexed) &&
            s.indexed > 0 &&
            s.indexed <= task.files + 1,
          'Invalid sample ' + label,
        );
        const checks = s.stdoutChecks;
        valid(
          checks?.profile === true &&
            Object.values(checks).every((v) => v === true) &&
            (mode !== 'quick' || checks.census === undefined),
          'Invalid output checks ' + label,
        );
        checkPlan(s, label);
        checkIndex(s, cold, label);
        if (kind === 'v4-cold') cold = s;
      }
    }
  }
  const summary = {};
  for (const mode of modes) {
    summary[mode] = {};
    for (const kind of series) {
      const scans = row.samples.filter((s) => s.version === mode && s.kind === kind);
      summary[mode][kind] = {
        samples: rounds,
        outputs: rounds,
        planned: rounds,
        named: scans.filter((s) => s.top).length,
        automatic: scans.filter((s) => s.focus?.automatic).length,
        medianMs: median(scans.map((s) => s.ms)),
      };
    }
  }
  valid(equal(row.summary, summary), 'Inconsistent project summary ' + task.id);
  return { id: task.id, samples: row.samples, summary };
}

export function comparison(report) {
  const tasks = checkHeader(report);
  const rows = tasks.map((task, i) => checkProject(report.results[i], task, i, report.meta));
  const samples = rows.flatMap((r) => r.samples);
  const elapsed = Date.parse(report.completed) - Date.parse(report.started);
  valid(
    samples.reduce((total, s) => total + s.ms, 0) <= elapsed + samples.length / 2 + 1,
    'Sequential scans exceed total elapsed time',
  );
  return {
    scans: samples.length,
    named: samples.filter((s) => s.top).length,
    planned: samples.filter((s) => s.focus).length,
    modes: report.meta.modes.map((mode) => {
      const medians = rows.map(({ id, summary }) => {
        const [v3, cold, warm] = series.map((kind) => summary[mode][kind].medianMs);
        return { id, v3, cold, warm };
      });
      const relative = (kind) => {
        const changes = medians.map((m) => change(m[kind], m.v3));
        return { median: median(changes), faster: changes.filter((n) => n > 0).length };
      };
      return { mode, medians, cold: relative('cold'), warm: relative('warm') };
    }),
  };
}

export function renderComparison(report) {
  const stats = comparison(report);
  const lines = [
    'All ' +
      stats.scans +
      ' scans matched the expected output and completed native planning. ' +
      stats.named +
      ' identified a named function in a tracked project file. ' +
      stats.planned +
      ' plans selected a tracked file.',
  ];
  for (const { mode, medians, cold, warm } of stats.modes) {
    lines.push(
      '',
      '### ' + (mode === 'full' ? 'Full scan' : 'Quick scan'),
      '',
      'Median time saved per project was **' +
        pct(cold.median) +
        '** with a cold V4 index and **' +
        pct(warm.median) +
        '** with a warm index. ' +
        'V4 took less time on ' +
        cold.faster +
        ' of ' +
        medians.length +
        ' projects cold and ' +
        warm.faster +
        ' of ' +
        medians.length +
        ' warm.',
      '',
      '| Project | V3 (s) | V4 cold (s) | V4 warm (s) | Cold saving | Warm saving |',
      '|---|---:|---:|---:|---:|---:|',
    );
    for (const m of medians)
      lines.push(
        '| ' +
          [
            m.id,
            time(m.v3),
            time(m.cold),
            time(m.warm),
            pct(change(m.cold, m.v3)),
            pct(change(m.warm, m.v3)),
          ].join(' | ') +
          ' |',
      );
  }
  return lines.join('\n') + '\n';
}

if (import.meta.main) {
  try {
    valid(process.argv.length === 3, 'Expected one report');
    process.stdout.write(renderComparison(JSON.parse(readFileSync(process.argv[2], 'utf8'))));
  } catch {
    // File and JSON parse errors can include local paths or report contents.
    console.error('Expected one complete, consistent V4 comparison JSON file.');
    process.exitCode = 1;
  }
}
