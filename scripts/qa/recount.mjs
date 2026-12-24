#!/usr/bin/env node
// Independently recount saved --json results without importing production code.
// Emit only trusted labels and numbers. Never echo commands, paths or project data.
import { readFileSync } from 'node:fs';

const UNITS = {
  memory: 'bytes',
  resident: 'bytes',
  cpu: 'seconds',
  gpu: 'milliseconds',
  vram: 'bytes',
  read: 'bytes',
  write: 'bytes',
};
const GATED = ['memory', 'cpu', 'gpu', 'vram']; // resource goals with intervals
const GOALS = ['speed', 'balanced', ...GATED];
const SIDES = ['base', 'trial', 'control'];
const STATUSES = ['keep', 'rejected', 'inconclusive'];
const CAPS = {
  elapsed: 'maxTime',
  memory: 'maxMemory',
  cpu: 'maxCpu',
  gpu: 'maxGpu',
  vram: 'maxVram',
  read: 'maxRead',
  write: 'maxWrite',
};

class Rejected extends Error {}
// Error messages use only constant text or labels from the lists above.
function need(ok, why) {
  if (!ok) throw new Rejected(why);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isIo = (key) => key === 'read' || key === 'write';
const num = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(3));

function median(values) {
  const s = [...values].sort((a, b) => a - b),
    mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function count(n, label) {
  need(
    Number.isInteger(n) && n >= 3 && n <= 100,
    label + ': invalid run count or raw samples missing (compact or incomplete)',
  );
  return n;
}

// Validate every reading before returning the median.
function group(values, runs, unit, zeroAllowed, label) {
  need(Array.isArray(values), label + ': raw samples missing (compact or incomplete)');
  need(values.length === runs, label + ': sample count differs from run count');
  need(
    values.every(
      (n) =>
        Number.isFinite(n) &&
        (zeroAllowed ? n >= 0 : n > 0) &&
        (unit !== 'bytes' || Number.isSafeInteger(n)),
    ),
    label + ': invalid reading for ' + unit,
  );
  return median(values);
}

// Check invariants only. This does not repeat bootstrapping or estimate noise.
function interval(v, mid, label) {
  need(
    [v.noise, v.low, v.high].every((n) => Number.isFinite(n) && n > 0) && v.low <= mid && mid <= v.high,
    label + ': inconsistent interval or noise',
  );
}

function knownMetrics(values, label) {
  need(isObject(values), label + ': metrics missing (compact or incomplete)');
  need(
    Object.keys(values).every((k) => Object.hasOwn(UNITS, k)),
    label + ': unknown metric',
  );
}

// Convert the original user amount independently of the CLI parser. Decimal
// exponents keep sub-millisecond limits precise at equality. Byte limits are
// floored to whole bytes before converting to Number.
function ceiling(request, unit) {
  const parts =
    typeof request === 'string' && /^([0-9]{1,16})(?:\.([0-9]{1,9}))?([a-zA-Z]+)$/.exec(request);
  need(parts, 'limits: invalid requested amount');
  const [, whole, decimal = '', suffix] = parts;
  let value;
  if (unit === 'bytes') {
    const power = ['B', 'KB', 'MB', 'GB', 'TB'].indexOf(suffix);
    const binary = ['B', 'KiB', 'MiB', 'GiB', 'TiB'].indexOf(suffix);
    need(power >= 0 || binary >= 0, 'limits: invalid byte unit');
    const factor = power >= 0 ? 1000n ** BigInt(power) : 1024n ** BigInt(binary);
    value = Number((BigInt(whole + decimal) * factor) / 10n ** BigInt(decimal.length));
  } else {
    need(suffix === 'ms' || suffix === 's', 'limits: invalid time unit');
    const scale = (unit === 'seconds' ? 0 : 3) - (suffix === 's' ? 0 : 3);
    value = Number(whole + '.' + (decimal || '0') + 'e' + scale);
  }
  need(value <= Number.MAX_SAFE_INTEGER, 'limits: requested amount too large');
  return value;
}

function recountLimits(report, elapsed, samples, declarations = [], result) {
  const actual = new Map();
  let outcome = 'pass';
  if (report !== undefined) {
    need(
      isObject(report) &&
        report.rule === 'every-run' &&
        Array.isArray(report.checks) &&
        report.checks.length > 0 &&
        report.checks.length <= Object.keys(CAPS).length,
      'limits: invalid report',
    );
    for (const c of report.checks) {
      need(
        isObject(c) &&
          typeof c.metric === 'string' &&
          Object.hasOwn(CAPS, c.metric) &&
          !actual.has(c.metric),
        'limits: duplicate or unknown metric',
      );
      const { metric, requested } = c;
      actual.set(metric, requested);
      const unit = metric === 'elapsed' ? 'seconds' : UNITS[metric];
      const limit = ceiling(requested, unit);
      need(c.unit === unit && c.limit === limit, 'limits: wrong unit or threshold');
      // Only complete readings are eligible. Direct-process GPU diagnostics
      // cannot stand in for the whole workload here.
      const group = metric === 'elapsed' ? elapsed : samples(metric);
      const max = group ? Math.max(...group) : null;
      const above = group ? group.reduce((n, v) => n + Number(v > limit), 0) : null;
      const status = above === null ? 'unavailable' : above === 0 ? 'pass' : 'exceeded';
      need(
        c.observedMax === max && c.above === above && c.runs === elapsed.length && c.status === status,
        'limits: per-run result differs',
      );
      if (status === 'exceeded') outcome = 'exceeded';
      else if (status === 'unavailable' && outcome === 'pass') outcome = 'inconclusive';
    }
    need(report.status === outcome, 'limits: overall result differs');
    need(result !== 'keep' || outcome === 'pass', 'limits: kept attempt outside limits');
    need(result !== 'inconclusive' || outcome !== 'exceeded', 'limits: exceeded limit must reject');
  }
  for (const objective of declarations) {
    for (const [metric, key] of Object.entries(CAPS)) {
      need(objective[key] === actual.get(metric), 'limits: report differs from declared objective');
    }
  }
  return report === undefined ? [] : ['every-run limits ' + actual.size + ' · ' + outcome];
}

function resourceReport(r) {
  need(isObject(r), 'resources: report missing');
  need(r.outputChecked === true, 'resources: output was not checked');
  const runs = count(r.runs, 'resources');
  need(
    group(r.samples, runs, 'seconds', false, 'elapsed') === r.seconds,
    'elapsed: reported median differs',
  );
  knownMetrics(r.metrics, 'resources');
  const shown = Object.entries(UNITS).map(([key, unit]) => {
    const m = r.metrics[key];
    if (m == null) return key + ' unavailable';
    need(m.unit === unit, key + ': unexpected unit');
    const mid = group(m.samples, runs, unit, isIo(key), key);
    need(m.median === mid, key + ': reported median differs');
    return key + ' ' + num(mid) + ' ' + unit + (key === 'resident' ? ' (direct process only)' : '');
  });
  if (r.directGpu !== undefined) {
    const d = r.directGpu;
    need(isObject(d) && d.scope === 'direct-process-only', 'direct GPU: invalid scope');
    need(r.metrics.gpu == null && r.metrics.vram == null, 'direct GPU: conflicting tree measurements');
    need(
      Array.isArray(d.processCounts) &&
        d.processCounts.length === runs &&
        d.processCounts.every((n) => n === null || (Number.isSafeInteger(n) && n > 0)) &&
        d.processCounts.some((n) => n > 1),
      'direct GPU: invalid process counts',
    );
    need(isObject(d.gpu) || isObject(d.vram), 'direct GPU: no readings');
    for (const key of ['gpu', 'vram']) {
      const m = d[key];
      if (m === null) continue;
      const label = 'direct ' + key;
      need(isObject(m) && m.unit === UNITS[key], label + ': unexpected unit');
      const mid = group(m.samples, runs, UNITS[key], false, label);
      need(m.median === mid, label + ': reported median differs');
      shown.push(label + ' ' + num(mid) + ' ' + m.unit + ' (children excluded)');
    }
  }
  shown.push(...recountLimits(r.limits, r.samples, (key) => r.metrics[key]?.samples));
  return [
    'resources · ' + runs + ' runs · elapsed median ' + num(r.seconds) + ' seconds',
    shown.join(' · '),
  ];
}

function timing(t) {
  need(isObject(t) && isObject(t.samples), 'timing: raw samples missing (compact or incomplete)');
  need(GOALS.includes(t.goal), 'timing: unknown goal');
  const runs = count(t.samples.base?.length, 'timing');
  const [before, after] = SIDES.map((s) => group(t.samples[s], runs, 'seconds', false, 'elapsed ' + s));
  need(t.runs === undefined || t.runs === runs, 'timing: reported run count differs');
  need(
    t.extendedFrom === undefined ||
      (Number.isInteger(t.extendedFrom) && t.extendedFrom >= 3 && t.extendedFrom < runs),
    'timing: invalid extension count',
  );
  need(t.before === before && t.after === after, 'elapsed: reported median differs');
  // fa-stats uses the ratio of the two medians.
  need(t.speedup === before / after, 'elapsed: speedup differs from the ratio of medians');
  interval(t, before / after, 'elapsed');
  need(Number.isFinite(t.minGain) && t.minGain >= 0 && t.minGain < 1, 'timing: invalid minimum gain');

  knownMetrics(t.resources, 'timing');
  const shown = Object.entries(UNITS).map(([key, unit]) => {
    const v = t.resources[key];
    if (v == null) return key + ' unavailable';
    need(v.unit === unit, key + ': unexpected unit');
    need(isObject(v.samples), key + ': raw samples missing (compact or incomplete)');
    const [a, b] = SIDES.map((s) => group(v.samples[s], runs, unit, isIo(key), key + ' ' + s));
    need(v.before === a && v.after === b, key + ': reported median differs');
    // A zero I/O baseline has no defined ratio or saving.
    const ratio = a > 0 ? b / a : null;
    need(
      v.ratio === ratio && v.saving === (ratio === null ? null : 1 - ratio),
      key + ': ratio or saving differs',
    );
    if (isIo(key))
      need(v.low === null && v.high === null && v.noise === null, key + ': unexpected statistics on I/O');
    else interval(v, a / b, key);
    if (ratio === null) return key + ' no ratio';
    if (Math.abs(v.saving) < 0.0005) return key + ' unchanged at displayed precision';
    return (
      key +
      ' ' +
      (Math.abs(v.saving) * 100).toFixed(1) +
      '% ' +
      (v.saving < 0 ? 'more' : 'less') +
      (key === 'resident' ? ' (direct process only)' : '')
    );
  });
  const memory = t.resources.memory;
  need(
    t.memoryRatio === (memory ? memory.after / memory.before : null),
    'memory: memoryRatio differs from raw readings',
  );
  return { runs, shown };
}

// Recheck resource winner conditions after validating timing data.
function winnerGates(t, objectives) {
  if (![t.goal, ...objectives.map((o) => o.goal)].some((g) => GATED.includes(g)))
    return 'winner (no resource gates)';
  need(
    objectives.length && objectives.every((o) => o.goal === t.goal),
    'winner: goal does not match the declared objective',
  );
  need(
    Number.isFinite(t.maxSlowdown) &&
      t.maxSlowdown >= 0 &&
      objectives.every((o) => o.slowdown === undefined || o.slowdown === t.maxSlowdown),
    'winner: slowdown limit missing or different',
  );
  const v = t.resources[t.goal];
  need(v, 'winner: goal metric unavailable');
  const floor = t.goal === 'cpu' ? 0.05 : t.goal === 'gpu' ? 5 : 0;
  need(
    SIDES.every((side) => median(v.samples[side]) >= floor),
    'winner: resource use is too brief to judge',
  );
  need(
    v.low > Math.max(1 + v.noise, 1 / (1 - t.minGain)),
    'winner: lower bound does not clear noise and minimum gain',
  );
  need(1 / t.low <= 1 + t.maxSlowdown, 'winner: elapsed lower bound crosses the slowdown limit');
  need(
    t.noise <= t.maxSlowdown || t.low > 1 + t.noise,
    'winner: elapsed control noise exceeds the slowdown limit without a clear speed gain',
  );
  return 'winner gates passed';
}

function check(view) {
  need(isObject(view) && view.schema === 1, 'not a saved --json result');
  need(!view.scan?.omitted, 'compact result');
  if (view.action === 'resources') return resourceReport(view.resources);

  need(view.attempts === undefined || Array.isArray(view.attempts), 'attempts: not a list');
  const attempts = new Map();
  for (const a of [...(view.attempts ?? []), ...(view.attempt === undefined ? [] : [view.attempt])]) {
    need(isObject(a) && typeof a.id === 'string', 'attempt: invalid entry');
    need(a.status === undefined && a.timing === undefined, 'compact result');
    need(
      !attempts.has(a.id) || JSON.stringify(attempts.get(a.id)) === JSON.stringify(a),
      'attempt: conflicting copies',
    );
    attempts.set(a.id, a);
  }
  const winner = view.winner === undefined ? undefined : attempts.get(view.winner);
  need(view.winner === undefined || winner, 'winner: not among the attempts in this file');
  need(
    !winner || (winner.result?.status === 'keep' && winner.result.timing),
    'winner: not a kept, measured attempt',
  );

  const lines = [];
  let skipped = 0,
    index = 0;
  for (const a of attempts.values()) {
    index++;
    const r = a.result;
    need(r === undefined || (isObject(r) && STATUSES.includes(r.status)), 'attempt: invalid result status');
    if (!r?.timing) {
      need(r?.status !== 'keep', 'attempt: kept without measurements');
      skipped++;
      continue;
    }
    const { runs, shown } = timing(r.timing);
    const name = /^a\d{1,6}$/.test(a.id) ? a.id : '#' + index;
    const objectives = [view.objective, view.search, a.objective].filter(isObject);
    const declared = a === winner ? objectives : [a.objective].filter(isObject);
    shown.push(
      ...recountLimits(
        r.timing.limits,
        r.timing.samples.trial,
        (key) => r.timing.resources[key]?.samples.trial,
        declared,
        r.status,
      ),
    );
    const verdict = a === winner ? ' · ' + winnerGates(r.timing, objectives) : '';
    lines.push(
      [
        name,
        r.status,
        'goal ' + r.timing.goal,
        runs + ' runs per side',
        'speedup ' + r.timing.speedup.toFixed(3) + 'x',
        ...shown,
      ].join(' · ') + verdict,
    );
  }
  need(lines.length, 'no attempt with raw measurements');
  return [
    'attempts · ' +
      lines.length +
      ' measured · ' +
      skipped +
      ' without measurements' +
      (winner ? '' : ' · no declared winner'),
    ...lines,
  ];
}

function load(path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new Rejected('cannot read the file');
  }
  // Windows PowerShell 5 redirects to UTF-16LE.
  const text = bytes
    .toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8')
    .replace(/^﻿/, '');
  // JSON parse errors can contain private input text.
  try {
    return JSON.parse(text);
  } catch {
    throw new Rejected('not valid JSON');
  }
}

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: recount.mjs <saved --json result>...');
  process.exitCode = 2;
}
files.forEach((file, i) => {
  try {
    const [head, ...rest] = check(load(file));
    console.log('result ' + (i + 1) + ': OK · ' + head);
    for (const line of rest) console.log('  ' + line);
  } catch (e) {
    process.exitCode = 1;
    console.error(
      'result ' + (i + 1) + ': FAIL · ' + (e instanceof Rejected ? e.message : 'unexpected data shape'),
    );
  }
});
