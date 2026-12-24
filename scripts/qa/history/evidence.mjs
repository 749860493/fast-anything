// An independent recount for the fixed nine-run history study. No repository code is executed.
import assert from 'node:assert/strict';
import { digest, digests } from './identity.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const sha = /^[a-f0-9]{64}$/;
const manifest = readFileSync(join(import.meta.dirname, 'sources.json'));
export const sources = JSON.parse(manifest);
export const modes = {
  zod: ['retain', 'flag', 'details'],
  debug: ['create'],
  next: ['refresh'],
  vscode: ['progress'],
};
const groups = ['base', 'trial', 'control'];
const metricUnit = { time: 'seconds', memory: 'bytes', cpu: 'seconds' };
const pos = (n) => Number.isFinite(n) && n > 0;
const close = (a, b) =>
  assert.ok(
    Number.isFinite(a) &&
      Number.isFinite(b) &&
      Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(a), Math.abs(b)),
    String(a) + ' differs from ' + b,
  );
const median = (xs) => xs.toSorted((a, b) => a - b)[4];

// Count the resamples whose fifth smallest item is at or below each rank.
// Precisely i of nine independent draws are from the first k entries.
const through = (k) =>
  [126, 84, 36, 9, 1].reduce((sum, c, j) => sum + BigInt(c * k ** (j + 5) * (9 - k) ** (4 - j)), 0n);
const weights = Array.from({ length: 9 }, (_, i) => through(i + 1) - through(i));
const total = through(9) ** 2n;
function ratio(a, b) {
  const rank = (x) => x.toSorted((l, r) => l - r);
  const x = rank(a),
    y = rank(b);
  const pairs = x
    .flatMap((v, i) => y.map((w, j) => [v / w, weights[i] * weights[j]]))
    .sort(([a], [b]) => a - b);
  let cumulative = 0n,
    low;
  for (const [v, weight] of pairs) {
    cumulative += weight;
    if (cumulative * 40n >= total) low ??= v;
    if (cumulative * 40n >= 39n * total) return [low, v];
  }
  throw Error('Incomplete percentile count');
}
function decision(low, high, noise, limit) {
  if (limit === undefined) return 'measured';
  if (low > Math.max(limit, noise) + 1e-12) return 'regression';
  if (high <= limit + 1e-12 && (noise <= limit + 1e-12 || 1 / (1 + high) > 1 + noise + 1e-12))
    return 'pass';
  return 'inconclusive';
}
export function checkRow(row, limit) {
  assert.ok(Object.hasOwn(metricUnit, row.metric));
  assert.equal(row.unit, metricUnit[row.metric]);
  assert.equal(row.limit, limit);
  if (!row.samples) {
    assert.notEqual(row.metric, 'time');
    assert.equal(row.status, limit === undefined ? 'unavailable' : 'inconclusive');
    assert.equal(row.before, undefined);
    assert.equal(row.after, undefined);
    assert.equal(row.change, undefined);
    for (const key of ['low', 'high', 'noise']) assert.equal(row[key], undefined);
    return;
  }
  assert.deepEqual(Object.keys(row.samples).sort(), [...groups].sort());
  for (const name of groups) {
    const sample = row.samples[name];
    assert.equal(sample.length, 9);
    assert.ok(Array.from(sample).every(pos));
  }
  const { base, trial, control } = row.samples;
  close(row.before, median(base));
  close(row.after, median(trial));
  close(row.change, row.after / row.before - 1);
  assert.ok(
    pos(row.noise) &&
      row.low > -1 &&
      row.low <= row.change + 1e-10 &&
      row.high >= row.change - 1e-10 &&
      Number.isFinite(row.high),
  );
  assert.equal(row.status, decision(row.low, row.high, row.noise, limit));
  const [low, high] = ratio(base, trial);
  const [a, b] = ratio(base, control);
  const exact = {
    low: 1 / high - 1,
    high: 1 / low - 1,
    noise: Math.max(0.005, Math.abs(1 - a), Math.abs(1 - b)),
  };
  return { ...exact, status: decision(exact.low, exact.high, exact.noise, limit) };
}
function combined(values) {
  return ['mismatch', 'regression', 'inconclusive'].find((s) => values.includes(s)) ?? 'pass';
}
export function verifyReview(entry, study, kind) {
  const {
    base,
    head,
    report: r,
    observations: [a, b],
    policy,
  } = entry;
  assert.equal(entry.kind, kind);
  assert.equal(entry.id, study.id);
  for (const id of [base, head]) assert.match(id, /^[a-f0-9]{40}$/);
  assert.notEqual(base, head);
  for (const id of [entry.before, entry.after, r.policyHash]) assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(entry.before === entry.after, kind === 'control');
  assert.equal(r.action, 'pr');
  assert.equal(r.platform, 'win32');
  assert.equal(r.project, '.');
  assert.deepEqual(policy.protect, ['driver.mjs', 'check.mjs', 'ms.cjs', 'files']);
  assert.equal(entry.observations.length, 2);
  assert.ok(
    entry.changed.every((path) =>
      /^(subject\.ts|review-note\.md|runtime\/(?:[\w-]+\/)*[\w.-]+\.js)$/.test(path),
    ),
  );
  assert.equal(r.schema, 1);
  assert.equal(r.base, base);
  assert.equal(r.baseline, base);
  assert.equal(r.head, head);
  assert.equal(r.changedFiles, entry.changed.length);
  assert.equal(r.outsideProject, 0);
  assert.equal(r.protectedInput, false);
  assert.equal(r.runs, 9);
  assert.deepEqual(r.omitted, []);
  assert.equal(r.policyHash, digest(JSON.stringify(policy, null, 2) + '\n'));
  assert.equal(policy.runs, 9);
  assert.equal(policy.timeout, 30);
  assert.equal(policy.schema, 1);
  assert.deepEqual(policy.test, ['node', '--expose-gc', '--test', 'check.mjs']);
  assert.deepEqual(policy.suggest, ['runtime', 'subject.ts']);
  const workloads = kind === 'semantics' ? ['semantics'] : modes[study.driver];
  const limits = { time: 15, memory: 20, ...(['next', 'debug'].includes(study.driver) ? { cpu: 25 } : {}) };
  assert.deepEqual(
    policy.workloads,
    workloads.map((id) => ({
      id,
      run: ['node', '--expose-gc', 'driver.mjs', id],
      maxIncreasePercent: limits,
    })),
  );
  assert.deepEqual(
    r.workloads,
    workloads.map((id) => ({ id, maxIncreasePercent: limits })),
  );
  assert.deepEqual(
    r.checks.map((c) => c.id),
    workloads,
  );
  assert.equal(entry.exit, ['pass', 'skipped'].includes(r.status) ? 0 : 3);
  assert.equal(r.status, combined(r.checks.map((c) => c.status)));
  if (kind === 'semantics') {
    assert.ok(a.semantics && b.semantics);
    if (study.driver === 'debug')
      assert.deepEqual([a.semantics, b.semantics], [{ enabled: false }, { enabled: true }]);
    else
      for (const output of [a.semantics, b.semantics]) {
        assert.equal(output.size, 80);
        assert.equal(output.files, 32);
        assert.equal(output.batches, 1);
        assert.match(output.sha256, sha);
      }
    assert.notDeepEqual(a.semantics, b.semantics);
    assert.equal(r.status, 'mismatch');
    assert.equal(r.checks[0].reason, 'mismatch');
    assert.deepEqual(r.checks[0].rows, []);
    assert.equal(r.suggestion, undefined);
    return [];
  }
  if (kind === 'control') {
    assert.deepEqual(entry.changed, ['review-note.md']);
    assert.deepEqual(entry.observations, [{}, {}]);
  } else {
    assert.ok(
      entry.changed.length > 0 &&
        entry.changed.every((p) => p === 'subject.ts' || p.startsWith('runtime/')),
    );
    for (const mode of workloads) {
      assert.ok(a[mode]);
      assert.deepEqual(a[mode], b[mode]);
    }
    if (study.driver === 'zod') {
      assert.deepEqual(a.flag, { rejected: 320000, issues: 0 });
      assert.deepEqual(a.details, { rejected: 320000, issues: 320000 });
      assert.equal(a.retain.retainedResults, 768);
      assert.match(a.retain.sha256, sha);
    }
    if (study.driver === 'debug') assert.deepEqual(a.create, { disabled: 100000 });
    if (study.driver === 'next') {
      assert.match(a.refresh.sha256, sha);
      assert.deepEqual(a.refresh, { size: 12000, files: 32, batches: 4, sha256: a.refresh.sha256 });
    }
    if (study.driver === 'vscode') {
      assert.equal(a.progress.records, 2048);
      assert.equal(a.progress.bytes, 165888);
      assert.match(a.progress.sha256, sha);
    }
    if (['debug', 'zod'].includes(study.driver)) {
      for (const obs of [a, b]) {
        const { alive, total } = obs.weak;
        assert.equal(total, study.driver === 'debug' ? 4096 : 768);
        assert.ok(Number.isSafeInteger(alive) && alive >= 0 && alive <= total);
        if (study.driver === 'zod') assert.equal(obs.weak.sha256, obs.retain.sha256);
      }
    }
  }
  if (r.diagnosis) {
    assert.equal(r.status, 'regression');
    assert.equal(r.diagnosis.boundary.from, base);
    assert.equal(r.diagnosis.boundary.to, head);
    assert.equal(r.diagnosis.boundary.adjacent, true);
    const check = r.checks.find((c) => c.id === r.diagnosis.id);
    assert.equal(check?.rows.find((row) => row.metric === r.diagnosis.metric)?.status, 'regression');
    const hot = r.diagnosis.hotspot;
    if (hot) {
      assert.ok(entry.changed.includes(hot.file));
      assert.match(hot.name, /^[\w.$-]+$/);
    }
  }
  if (r.suggestion) {
    assert.equal(r.status, 'regression');
    assert.ok(['withheld', 'verified'].includes(r.suggestion.status));
    if (r.suggestion.status === 'verified') {
      assert.match(r.suggestion.sha256, /^[a-f0-9]{64}$/);
      assert.equal(r.suggestion.checks.length, r.checks.length);
      assert.ok(r.suggestion.checks.every((c) => c.status === 'pass'));
    }
  }
  return r.checks.flatMap((c) => {
    assert.equal(c.observed?.stdout, 'exact', study.id + ' ' + kind + ' ' + c.id + ' ' + c.reason);
    assert.equal(c.tested, true);
    assert.deepEqual(c.testCounts, { runner: 'node:test', before: 1, after: 1 });
    assert.equal(c.runs, 9);
    assert.deepEqual(
      c.rows.map((row) => row.metric),
      ['time', 'memory', 'cpu'],
    );
    assert.equal(c.status, combined(c.rows.map((row) => row.status)));
    return c.rows.flatMap((row) => {
      const limit = limits[row.metric];
      const exact = checkRow(row, limit === undefined ? undefined : limit / 100);
      return exact && exact.status !== row.status
        ? [
            {
              id: entry.id,
              kind,
              mode: c.id,
              metric: row.metric,
              measured: row.status,
              exact: exact.status,
            },
          ]
        : [];
    });
  });
}
export function verifyRound(round) {
  const { machine, records } = round;
  assert.equal(Array.isArray(records), true);
  assert.equal(machine.sourcesSha256, digest(manifest));
  assert.match(machine.cliSha256, sha);
  assert.equal(machine.driversSha256, digests(join(import.meta.dirname, 'drivers')));
  assert.match(machine.version, /^4\./);
  assert.ok(machine.memoryBytes > 0 && machine.logicalCPUs > 0);
  assert.equal(machine.fixtureSha256, digest(readFileSync(join(import.meta.dirname, 'fixtures.mjs'))));
  assert.match(machine.workerSha256, /^[a-f0-9]{64}$/);
  assert.match(machine.distributionSha256, /^[a-f0-9]{64}$/);
  assert.match(machine.started, /^\d{4}-\d\d-\d\dT/);
  assert.equal(machine.platform, 'win32');
  assert.deepEqual(machine.kinds, ['history', 'control', 'semantics']);
  const names = sources.map((s) => s.id);
  assert.ok([names, names.toReversed()].some((ns) => JSON.stringify(ns) === JSON.stringify(machine.order)));
  const indexed = new Map(records.map((e) => [e.id + '-' + e.kind, e]));
  assert.equal(indexed.size, 16);
  assert.equal(records.length, 16);
  const disagreements = [];
  const controls = { pass: 0, inconclusive: 0, regression: 0, mismatch: 0 };
  for (const study of sources) {
    const get = (kind) => indexed.get(study.id + '-' + kind);
    const main = get('history');
    for (const kind of ['history', 'control', ...([440, 68743].includes(study.pr) ? ['semantics'] : [])]) {
      const entry = get(kind);
      assert.ok(entry, study.id + ' ' + kind);
      disagreements.push(...verifyReview(entry, study, kind));
      assert.equal(entry.before, main.before);
      if (kind !== 'control') assert.equal(entry.after, main.after);
      else {
        assert.deepEqual(entry.policy, main.policy);
        for (const c of entry.report.checks) controls[c.status]++;
      }
    }
  }
  assert.equal(
    Object.values(controls).reduce((a, b) => a + b),
    11,
  );
  return { controls, disagreements };
}

export function verifyRepair(proof) {
  const vs = proof.id === 'vscode';
  assert.ok(vs || proof.id === 'zod');
  const source = sources.find((s) => s.id === (vs ? 'vscode' : 'zod-lazy'))[vs ? 'before' : 'after'];
  assert.equal(proof.source, source.sha);
  assert.equal(proof.author, vs ? 'agent' : 'builtin');
  assert.equal(
    proof.independentSha256,
    digest(readFileSync(join(import.meta.dirname, vs ? 'compare-vscode.mjs' : '../feats/zod/compare.mjs'))),
  );
  const driver = vs ? 'drivers/vscode.mjs' : '../corpus/drivers/zod.mjs';
  assert.equal(
    proof.driverSha256,
    digest(readFileSync(join(import.meta.dirname, driver), 'utf8').replaceAll('\r\n', '\n')),
  );
  assert.equal(proof.focus, vs ? 'fixCarriageReturn' : 'getEnumValues');
  assert.ok(Number.isFinite(Date.parse(proof.started)));
  assert.ok(['keep', 'rejected', 'inconclusive'].includes(proof.status));
  if (proof.status !== 'keep') {
    assert.equal(proof.patch, undefined);
    assert.equal(proof.exportHash, undefined);
    assert.equal(proof.outputChecked, undefined);
    assert.equal(typeof proof.reason, 'string');
    if (proof.timing?.samples) {
      for (const key of groups) {
        assert.equal(proof.timing.samples[key].length, 9);
        assert.ok(proof.timing.samples[key].every(pos));
      }
      close(proof.timing.before, median(proof.timing.samples.base));
      close(proof.timing.after, median(proof.timing.samples.trial));
    }
    return;
  }
  for (const key of [
    'before',
    'after',
    'driverSha256',
    'testsSha256',
    'policySha256',
    'patch',
    'exportHash',
  ])
    assert.match(proof[key], /^[a-f0-9]{64}$/);
  assert.notEqual(proof.before, proof.after);
  assert.equal(proof.outputChecked, true);
  assert.equal(proof.observed.stdout, 'exact');
  assert.ok(proof.checks.includes('test'));
  const r = proof.replay;
  assert.equal(r.capture.tests, 'passed');
  assert.ok(r.recorded >= r.heldOut && r.heldOut > 0);
  assert.equal(r.capture.targets.length, 1);
  const [target] = r.capture.targets;
  assert.equal(target.visible + target.heldOut, r.recorded);
  assert.ok(target.fromTests > 0);
  assert.equal(target.heldOut, r.heldOut);
  assert.equal(target.unusable, 0);
  assert.equal(r.targets.length, 1);
  const [found] = r.targets;
  assert.equal(found.source.split('::').at(-1), proof.focus);
  assert.equal(target.target, found.source);
  assert.equal(r.mutants, 3);
  assert.ok(r.caught >= 1);
  assert.equal(found.counts.mutations.length, r.mutants);
  assert.equal(found.counts.mutations.filter((m) => m.status === 'caught').length, r.caught);
  for (const key of ['recorded', 'heldOut', 'mutants', 'caught', 'generated', 'witnesses', 'skipped'])
    assert.equal(found.counts[key], r[key]);
  const t = proof.timing;
  assert.equal(t.goal, 'speed');
  assert.equal(t.recheck.method, 'exact-median-bootstrap');
  assert.equal(t.recheck.agrees, true);
  assert.equal(t.recheck.passesTimeThreshold, true);
  for (const key of groups) {
    assert.equal(t.samples[key].length, 9);
    assert.ok(t.samples[key].every(pos));
  }
  close(t.before, median(t.samples.base));
  close(t.after, median(t.samples.trial));
  close(t.speedup, t.before / t.after);
  const [low, high] = ratio(t.samples.base, t.samples.trial);
  const [a, b] = ratio(t.samples.base, t.samples.control);
  const noise = Math.max(0.005, Math.abs(1 - a), Math.abs(1 - b));
  close(t.recheck.low, low);
  close(t.recheck.high, high);
  close(t.recheck.noise, noise);
  assert.ok(low >= 1 + Math.max(noise, t.minGain));
  for (const [key, unit] of [
    ['memory', 'bytes'],
    ['resident', 'bytes'],
    ['cpu', 'seconds'],
  ]) {
    const row = t.resources[key];
    assert.equal(row.unit, unit);
    for (const name of groups) {
      assert.equal(row.samples[name].length, 9);
      assert.ok(row.samples[name].every(pos));
    }
    close(row.before, median(row.samples.base));
    close(row.after, median(row.samples.trial));
    close(row.ratio, row.after / row.before);
    close(row.saving, 1 - row.ratio);
  }
  close(t.memoryRatio, t.resources.memory.ratio);
  assert.equal(proof.validation.cases, vs ? 101765 : 4100);
  if (vs) {
    assert.equal(proof.validation.comparisons, 203530);
    assert.equal(proof.output.records, 2048);
  } else {
    assert.equal(proof.output.schemas, 128);
    assert.equal(proof.validation.parses, 49184);
    assert.equal(proof.output.checksum, 2999631808);
    assert.equal(proof.patch, proof.exportHash);
  }
  assert.match(proof.validation.sha256, /^[a-f0-9]{64}$/);
}
export function verifyEvidence(data) {
  assert.equal(data.schema, 1);
  // The review bundle may contain relative source names, never machine paths or raw logs.
  const inspect = (item) => {
    if (typeof item === 'string')
      assert.doesNotMatch(item, /(?:[A-Za-z]:[\\/]|^\/|\\|[\r\n]|[\w.-]+@[\w-]+\.)/);
    if (item && typeof item === 'object')
      for (const [k, v] of Object.entries(item)) {
        assert.ok(!['stderr', 'commandOutput', 'raw', 'cwd', 'workspace', 'token', 'env'].includes(k));
        inspect(v);
      }
  };
  inspect(data);
  assert.deepEqual(data.sources, sources);
  assert.equal(data.rounds.length, 2);
  const [a, b] = data.rounds;
  assert.deepEqual(a.machine.order, b.machine.order.toReversed());
  for (const key of [
    'cliSha256',
    'distributionSha256',
    'workerSha256',
    'driversSha256',
    'fixtureSha256',
    'version',
    'node',
    'platform',
    'arch',
    'cpu',
    'logicalCPUs',
    'memoryBytes',
    'esbuild',
  ])
    assert.equal(a.machine[key], b.machine[key]);
  assert.notEqual(a.machine.started, b.machine.started);
  for (const entry of a.records) {
    const copy = b.records.find((x) => x.id === entry.id && x.kind === entry.kind);
    assert.ok(copy);
    for (const key of ['before', 'after', 'base', 'head', 'policy', 'changed', 'observations'])
      assert.deepEqual(entry[key], copy[key]);
  }
  const counts = data.rounds.map(verifyRound);
  assert.deepEqual(
    data.repairs.map((p) => p.id),
    ['zod', 'vscode'],
  );
  assert.deepEqual(
    data.repeats.map((p) => p.id),
    ['zod', 'vscode'],
  );
  const [z, v] = data.repairs;
  const [zz, vv] = data.repeats;
  assert.ok(z.started < v.started && v.started < vv.started && vv.started < zz.started);
  for (const [i, first] of data.repairs.entries()) {
    const second = data.repeats[i];
    assert.equal(first.order, 'forward');
    assert.equal(second.order, 'reverse');
    const keys = [
      'source',
      'author',
      'focus',
      'output',
      'driverSha256',
      'testsSha256',
      'policySha256',
      'before',
      'independentSha256',
    ];
    if (first.status === 'keep' && second.status === 'keep')
      keys.push('after', 'patch', 'exportHash', 'validation');
    for (const key of keys) assert.deepEqual(first[key], second[key]);
  }
  for (const proof of [...data.repairs, ...data.repeats]) {
    for (const key of [
      'cliSha256',
      'workerSha256',
      'distributionSha256',
      'driversSha256',
      'fixtureSha256',
      'sourcesSha256',
    ])
      assert.equal(proof.build[key], a.machine[key]);
    verifyRepair(proof);
    if (proof.id === 'vscode')
      assert.deepEqual(
        proof.output,
        a.records.find((e) => e.id === 'vscode' && e.kind === 'history').observations[0].progress,
      );
  }
  return counts;
}
