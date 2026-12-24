import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { dir, repo } from '../scripts/qa/corpus/checkout.mjs';
import { comparison, renderComparison } from '../scripts/qa/corpus/summary-v4.mjs';
import { validateMemoryRun, validateMemoryStudies } from '../scripts/qa/feats/validate.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const reports = join(repo, 'docs', 'benchmarks');
const initialPath = join(reports, 'v4-initial-windows-x64.json');
const finalPath = join(reports, 'v4-windows-x64.json');
const initial = read(initialPath);
const pinned = read(join(dir, 'revisions.json'));
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const initialHash = '1e894e49b3ab34c93ee825ae9c20662847a89f76cf42c6b0c36b2ecf09c58a77';
const kinds = ['v3', 'v4-cold', 'v4-warm'];

test('memory evidence has positive samples, matched outputs and independent timing and memory support', () => {
  validateMemoryStudies();
  const automatic = read(join(repo, 'scripts', 'qa', 'feats', 'count-lines', 'automatic.json'));
  const graph = read(join(repo, 'scripts', 'qa', 'feats', 'ram', 'evidence.json'));
  for (const change of [
    (r) => {
      r.memory.samples.control.fill(r.memory.before * 2);
    },
    (r) => {
      r.resident.samples.trial.pop();
    },
    (r) => {
      r.resident.after -= 1;
    },
    (r) => {
      r.resident.scope = 'full-process-tree';
    },
    (r) => {
      r.elapsed.low = 0.9;
    },
    (r) => {
      r.checks.replay.caught = 2;
    },
    (r) => {
      r.checks.stdout = 'filtered';
    },
    (r) => {
      r.memory.saving = 0.95;
    },
    (r) => {
      r.localPath = 'C:/private/repo';
    },
  ]) {
    const changed = structuredClone(automatic);
    change(changed);
    assert.throws(() => validateMemoryRun(changed), assert.AssertionError);
  }
  graph.inputs[0].bytes -= 1;
  assert.throws(() => validateMemoryRun(graph), assert.AssertionError);
});
const cli = (file) =>
  spawnSync(process.execPath, [join(dir, 'summary-v4.mjs'), file], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });

// Independent of measure.mjs, including the average of both middle values.
function middle(values) {
  const list = [...values].sort((a, b) => a - b);
  return (list[Math.floor((list.length - 1) / 2)] + list[Math.floor(list.length / 2)]) / 2;
}

for (const path of [initialPath, ...(existsSync(finalPath) ? [finalPath] : [])]) {
  const generation = path === initialPath ? 'initial' : 'current';
  test(
    generation + ' published evidence independently reproduces all rows, coverage and project savings',
    () => {
      const report = read(path);
      const local = /file:\/|[a-z]:[\\/]|\/Users\/|\/home\/|\.fast-anything[\\/]/i;
      assert.ok(!local.test(JSON.stringify(report)), 'Local path in public scanner evidence');
      const raw = report.results.flatMap((r) => r.samples);
      assert.deepEqual(
        report.meta.projects,
        pinned.map((t) => t.id),
      );
      assert.deepEqual(report.meta.modes, ['full', 'quick']);
      assert.equal(raw.length, pinned.length * 2 * 3 * report.meta.rounds);
      const stats = comparison(report);
      assert.equal(stats.scans, raw.length);
      assert.equal(stats.named, raw.filter((s) => s.top?.file).length);
      assert.equal(stats.planned, raw.filter((s) => s.focus?.file).length);
      assert.deepEqual(
        stats.modes.map((t) => t.mode),
        report.meta.modes,
      );
      for (const { mode, medians, cold, warm } of stats.modes) {
        const expected = report.results.map((row) => {
          const [v3, cold, warm] = kinds.map((kind) => {
            const samples = row.samples.filter((s) => s.version === mode && s.kind === kind);
            assert.deepEqual(
              samples.map((s) => s.round),
              Array.from({ length: report.meta.rounds }, (_, i) => i + 1),
            );
            const ms = middle(samples.map((s) => s.ms));
            assert.equal(row.summary[mode][kind].medianMs, ms);
            return ms;
          });
          return { id: row.id, v3, cold, warm };
        });
        assert.deepEqual(medians, expected);
        for (const [key, summary] of [
          ['cold', cold],
          ['warm', warm],
        ]) {
          const percentages = expected.map((r) => (100 * (r.v3 - r[key])) / r.v3);
          assert.ok(Math.abs(summary.median - middle(percentages)) < 1e-10);
          assert.equal(summary.faster, percentages.filter((n) => n > 0).length);
        }
      }
      const result = cli(path);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, renderComparison(report));
      assert.doesNotMatch(result.stdout, /file:\/|[a-z]:[\\/]|\/Users\/|\/home\/|\.fast-anything|<script/i);
      assert.deepEqual(report, read(path));
    },
  );
}

test('the initial published observations are pinned independently of line endings or indentation', () => {
  assert.equal(digest(initial), initialHash);
  const stats = comparison(initial);
  assert.equal(stats.scans, 216);
  assert.deepEqual(
    stats.modes.map((m) => [
      m.mode,
      m.cold.median.toFixed(1),
      m.cold.faster,
      m.warm.median.toFixed(1),
      m.warm.faster,
    ]),
    [
      ['full', '1.9', 7, '8.2', 8],
      ['quick', '6.8', 8, '8.1', 10],
    ],
  );
  // Internal consistency cannot authenticate a nonmedian edit. The public file pin can.
  const changed = structuredClone(initial);
  changed.results[0].samples[0].ms++;
  assert.deepEqual(comparison(changed), stats);
  assert.notEqual(digest(changed), initialHash);
});

function subset() {
  return structuredClone({
    ...initial,
    meta: { ...initial.meta, projects: [initial.meta.projects[0]] },
    results: initial.results.slice(0, 1),
  });
}

test('two-round subset retains ties, half milliseconds, missing attributions and slower projects', () => {
  const report = subset();
  report.meta.modes = ['quick'];
  report.meta.rounds = 2;
  const [row] = report.results;
  row.samples = row.samples.filter((s) => s.version === 'quick' && s.round <= 2);
  row.summary = { quick: {} };
  for (const kind of kinds) {
    const base = kind === 'v4-warm' ? 33000 : 30000;
    const scans = row.samples.filter((s) => s.kind === kind);
    for (const s of scans) s.ms = base + s.round - 1;
    scans[0].top = null;
    scans[0].focus = null;
    row.summary.quick[kind] = {
      samples: 2,
      outputs: 2,
      named: 1,
      planned: 2,
      automatic: Number(scans[1].focus.automatic),
      medianMs: base + 0.5,
    };
  }
  const stats = comparison(report);
  assert.deepEqual([stats.scans, stats.named, stats.planned], [6, 3, 3]);
  assert.deepEqual(stats.modes[0].medians, [{ id: 'zod', v3: 30000.5, cold: 30000.5, warm: 33000.5 }]);
  assert.deepEqual(stats.modes[0].cold, { median: 0, faster: 0 });
  assert.equal(stats.modes[0].warm.faster, 0);
  assert.match(renderComparison(report), /-10\.0%/);
});

function rejects(cases) {
  for (const [description, mutate] of Object.entries(cases)) {
    const report = subset();
    const [row] = report.results;
    const [v3, cold, warm, full, , fullWarm] = row.samples;
    mutate({ report, meta: report.meta, row, v3, cold, warm, full, fullWarm });
    assert.throws(() => comparison(report), Error, description);
  }
}

test('invalid headers, revisions, scanner identities, workload arguments and hashes are rejected', () => {
  rejects({
    'incomplete run': ({ report }) => delete report.completed,
    'bad timestamp': ({ report }) => (report.started = '2026-02-31T12:00:00.000Z'),
    'negative duration': ({ report }) => (report.completed = '2020-01-01T00:00:00.000Z'),
    'sequential times exceed total duration': ({ report }) =>
      (report.completed = new Date(Date.parse(report.started) + 1).toISOString()),
    'unknown schema': ({ report }) => (report.schema = 2),
    'too many rounds': ({ meta }) => (meta.rounds = 11),
    'duplicate mode': ({ meta }) => (meta.modes = ['quick', 'quick']),
    'missing project': ({ report }) => (report.results = []),
    'duplicated project': ({ report, meta, row }) => {
      report.results.push(row);
      meta.projects.push(row.id);
    },
    'wrong scanner': ({ meta }) => (meta.builds.v4.version = '3.9.9'),
    'missing worker hash': ({ meta }) => delete meta.builds.v3.worker,
    'bad coordinator hash': ({ meta }) => (meta.builds.v4.coordinator = 'not-a-hash'),
    'changed pin': ({ row }) => (row.hash = 'a'.repeat(40)),
    'changed ref': ({ row }) => (row.ref = 'main'),
    'altered workload description': ({ row }) => (row.workload = 'other'),
    'wrong project size': ({ row }) => row.files++,
    'changed command': ({ row }) => row.argv.push('--other'),
    'changed driver': ({ row }) => (row.workloadSha256 = 'f'.repeat(64)),
    'changed output': ({ row }) => (row.stdoutSha256 = '0'.repeat(64)),
  });
});

test('missing, duplicate, reordered, failed and inconsistent samples cannot enter a median', () => {
  rejects({
    'missing observation': ({ row }) => row.samples.pop(),
    'duplicate replacing missing': ({ row }) => (row.samples[3] = row.samples[0]),
    'wrong kind': ({ v3 }) => (v3.kind = 'v4'),
    'wrong mode': ({ v3 }) => (v3.version = 'full'),
    'wrong round': ({ v3 }) => (v3.round = 4),
    'v3 out of rotation': ({ row }) => row.samples.splice(0, 2, ...row.samples.slice(0, 2).reverse()),
    'warm before cold': ({ row }) => row.samples.splice(1, 2, ...row.samples.slice(1, 3).reverse()),
    'failed scan': ({ v3 }) => (v3.failed = 'scan-exit-1'),
    'wrong stdout': ({ warm }) => (warm.output = false),
    'missing profile': ({ cold }) => delete cold.stdoutChecks.profile,
    'failed census': ({ full }) => (full.stdoutChecks.census = false),
    'quick census': ({ cold }) => (cold.stdoutChecks.census = true),
    'failed plan': ({ full }) => (full.planOk = false),
    'missing top field': ({ v3 }) => delete v3.top,
    'impossible share': ({ v3 }) => (v3.top.selfShare = 1.1),
    'missing source line': ({ v3 }) => (v3.focus.line = 0),
    'driver attribution': ({ cold }) => (cold.top.file = 'fa-workload.mjs'),
    'inconsistent rewrite': ({ cold }) => (cold.focus.rule = 'unknown-rule'),
    'changed count': ({ row }) => row.summary.quick.v3.automatic--,
    'changed median': ({ row }) => row.summary.full['v4-cold'].medianMs++,
    'missing summary': ({ row }) => delete row.summary,
    'alternate summary field': ({ row }) => (row.summary.quick.v3.extra = true),
  });
});

test('invalid elapsed times, impossible phase totals and invalid cold/warm accounting are rejected', () => {
  const cases = {};
  for (const ms of [null, 0, -1, 20000.5, '20000', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    cases['invalid ms ' + ms] = ({ v3 }) => (v3.ms = ms);
  rejects({
    ...cases,
    'negative phase': ({ cold }) => (cold.phases.analysisMs = -1),
    'non-numeric phase': ({ warm }) => (warm.phases.snapshotMs = '4'),
    'missing phases': ({ cold }) => delete cold.phases,
    'worker longer than scan': ({ cold }) => (cold.phases.workerMs = cold.ms + 1),
    'index longer than worker': ({ warm }) => (warm.index.seconds = warm.phases.workerMs / 1000 + 1),
    'impossible source count': ({ v3 }) => (v3.indexed = Infinity),
    'missing index': ({ warm }) => delete warm.index,
    'V3 with a V4 index': ({ v3, cold }) => (v3.index = cold.index),
    'wrong cache state': ({ cold }) => (cold.index.cache = 'warm'),
    'mismatch recorded': ({ cold }) => (cold.cacheMismatch = true),
    'cold source reuse': ({ cold }) => {
      cold.index.reused++;
      cold.index.parsed--;
    },
    'impossible cold removals': ({ cold }) => (cold.index.removed = 1),
    'negative count': ({ warm }) => {
      warm.index.parsed = -1;
      warm.index.reused++;
    },
    'incorrect index total': ({ warm }) => warm.indexed++,
    'warm reuse beyond population': ({ warm, cold }) => {
      warm.index.reused = cold.indexed + 1;
      warm.indexed = warm.index.parsed + warm.index.reused;
    },
    'partial unchanged full map': ({ fullWarm }) => {
      fullWarm.index.reused--;
      fullWarm.index.parsed++;
    },
  });
});

test('output and diagnostics omit private paths and untrusted text', () => {
  const secret = 'private-marker';
  const d = subset();
  const first = d.results[0].samples[0];
  const clean = renderComparison(d);
  d.meta.cpu = secret + '\n::error::[untrusted]';
  first.top.name = secret;
  first.focus.file = secret + '/source.ts';
  assert.equal(renderComparison(d), clean);
  for (const path of [
    'C:\\Users\\' + secret + '/x.ts',
    '/home/' + secret + '/x.ts',
    '../' + secret,
    'node_modules/' + secret,
  ]) {
    first.focus.file = path;
    assert.throws(
      () => renderComparison(d),
      (e) => !e.message.includes(secret),
    );
  }
  first.kind = secret;
  assert.throws(
    () => renderComparison(d),
    (e) => !e.message.includes(secret),
  );
  for (const file of [join(dir, secret + '.missing'), join(dir, 'summary-v4.mjs')]) {
    const run = cli(file);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.trim(), 'Expected one complete, consistent V4 comparison JSON file.');
  }
});
