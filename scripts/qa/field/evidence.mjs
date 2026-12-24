// Validate the review plans and independently recount every archived numeric row.
// Verification reads only the archive, reviewed drivers, pinned metadata and source policies.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkRow } from '../history/evidence.mjs';
import { hash, json, write } from '../history/fixtures.mjs';
import { driverBytes, here, lab, pins, policy } from './prepare.mjs';

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const digest = (p) => hash(readFileSync(p));
const cases = {
  semver: [
    'history',
    'behavior',
    'control',
    'repair',
    'recheck',
    'long-control',
    'long-recheck',
    'refined-repair',
    'refined-recheck',
    'long-refined-recheck',
  ],
  attrs: ['as-submitted', 'history', 'control'],
  shrink: ['as-submitted', 'strict', 'history', 'control'],
};
const titles = Object.entries(cases)
  .flatMap(([name, kinds]) => kinds.map((kind) => name + '-' + kind))
  .sort();
const combined = (states) =>
  ['mismatch', 'regression', 'inconclusive'].find((status) => states.includes(status)) ?? 'pass';
const sha = /^[a-f0-9]{64}$/;
export function check(bundle) {
  assert.equal(bundle.schema, 1);
  assert.equal(bundle.pins, digest(join(here, 'pins.json')));
  const ids = bundle.reviews.map((row) => row.inputs.project + '-' + row.inputs.kind);
  assert.deepEqual(ids.toSorted(), titles);
  for (const [proof, digest] of [
    [bundle.comparison, '240cdaed0f30f1b418ba7df9c83ce737f0cfb9787e660a2d1f44cbc0562341e6'],
    [bundle.refinement, '0723bba082e078bc1831fa3aa676379b0d2e71662a6aca031f8270972a673deb'],
  ]) {
    assert.equal(proof.cases, 84200);
    assert.equal(proof.resolved, 1670);
    assert.equal(proof.requests, 2874);
    assert.equal(proof.exactRequests, 120);
    assert.equal(proof.padded, proof.resolved);
    assert.equal(proof.original, 'bed6711fff88584a69d43c5066f5ee8355f1d8ec179af3148b7f3e744c50cfc2');
    assert.equal(proof.candidate, digest);
    assert.match(proof.patch, sha);
  }
  assert.equal(bundle.refinement.coreCases, 2160);
  const first = bundle.machines[0];
  const ordered = [];
  for (const m of bundle.machines) {
    assert.equal(m.pins, bundle.pins);
    assert.ok(Number.isFinite(Date.parse(m.started)));
    assert.match(m.node, /^v\d+\.\d+\.\d+$/);
    for (const key of ['platform', 'arch', 'cpu', 'version']) assert.ok(m[key]?.length);
    for (const key of ['logicalCPUs', 'memory']) assert.ok(Number.isSafeInteger(m[key]) && m[key] > 0);
    for (const k of [
      'node',
      'version',
      'platform',
      'arch',
      'cpu',
      'logicalCPUs',
      'memory',
      'dist',
      'worker',
      'cli',
    ])
      assert.equal(m[k], first[k], k);
    for (const k of ['dist', 'worker', 'cli']) assert.match(m[k], sha);
    if (m.cases.some((c) => c.name === 'attrs')) assert.ok(m.python);
    if (m.cases.some((c) => c.name === 'shrink')) assert.ok(m.rust);
    ordered.push(...m.cases.map(({ name, kind }) => name + '-' + kind));
  }
  assert.deepEqual(ids, ordered);
  const counts = { reviews: 0, measurements: 0, rows: 0, disagreements: [], controls: [] };
  const runIds = {};
  for (const { inputs, report: r, code, patch } of bundle.reviews) {
    const { project: name, kind: variant, changed, plan, preview } = inputs;
    const kind = variant.replace(/^(?:long-)?(?:refined-)?/, '');
    const refined = variant.includes('refined-');
    const proof = refined ? bundle.refinement : bundle.comparison;
    const spec = pins.projects[name];
    const title = name + '-' + variant;
    assert.equal(inputs.before, kind === 'repair' ? spec.after : spec.before);
    assert.equal(inputs.after, kind === 'control' ? spec.before : spec.after);
    assert.deepEqual(plan, policy(name, variant));
    assert.equal(inputs.driver, hash(driverBytes(name, variant)));
    assert.equal(r.policyHash, hash(json(plan)));
    assert.equal(r.action, 'pr');
    assert.equal(r.schema, 1);
    assert.equal(r.project, '.');
    assert.equal(r.runs, 9);
    assert.equal(r.platform, first.platform);
    assert.equal(r.outsideProject, 0);
    assert.equal(r.protectedInput, kind === 'as-submitted');
    assert.equal(r.base, r.baseline);
    for (const id of [r.base, r.head]) assert.match(id, /^[a-f0-9]{40}$/);
    assert.notEqual(r.base, r.head);
    assert.equal(preview.status, 'preview');
    assert.deepEqual(preview.checks, []);
    const { status, checks, diagnosis, suggestion, ...overview } = r;
    assert.deepEqual(preview, { ...overview, status: 'preview', checks: [] });
    assert.deepEqual(r.omitted, []);
    assert.deepEqual(
      r.workloads,
      plan.workloads.map(({ id, maxIncreasePercent }) => ({ id, maxIncreasePercent })),
    );
    assert.deepEqual(
      r.checks.map((c) => c.id),
      plan.workloads.map((c) => c.id),
    );
    const extra = name === 'attrs' && kind !== 'control' ? ['changelog.d/1646.change.md'] : [];
    const expected =
      kind === 'control'
        ? ['FIELD.md']
        : [...spec.source, ...extra, ...(kind === 'as-submitted' ? spec.freeze : [])].sort();
    assert.deepEqual(changed, expected);
    assert.equal(r.changedFiles, changed.length);
    assert.equal(code, r.status === 'pass' ? 0 : 3);
    assert.equal(r.status, combined(r.checks.map((c) => c.status)));
    assert.equal(r.suggestion?.status === 'verified', false);
    if (r.diagnosis) {
      const d = r.diagnosis;
      assert.equal(r.status, 'regression');
      assert.ok(
        r.checks
          .find((c) => c.id === d.id)
          ?.rows.some((row) => row.metric === d.metric && row.status === 'regression'),
      );
      if (d.boundary)
        assert.deepEqual(d.boundary, { from: r.base, to: r.head, adjacent: true, probes: [] });
      if (d.hotspot) {
        assert.ok(changed.includes(d.hotspot.file));
        assert.ok(Number.isInteger(d.hotspot.line) && d.hotspot.line > 0);
        assert.ok(d.hotspot.share >= 0 && d.hotspot.share <= 1);
      }
    }
    if (['repair', 'recheck'].includes(kind)) {
      assert.equal(inputs.author, 'coding agent');
      assert.equal(hash(patch), inputs.patch);
      if (kind === 'repair') assert.equal(proof.patch, inputs.patch);
      assert.match(patch, /^diff --git a\/functions\/parse\.js b\/functions\/parse\.js\n/);
      assert.equal(patch.match(/^diff --git /gm)?.length, 1);
      const blob = refined
        ? '5b6d73a2e6e344e434c31d6dbe884dff0abbec61'
        : '0ebfa59fe7af4d0a8636dad7315af40334dcd876';
      assert.equal(patch.split('\n')[1].split('..')[1], blob + ' 100644');
    } else {
      assert.equal(patch, undefined);
      assert.equal(inputs.patch, undefined);
    }
    runIds[title] = r;
    counts.reviews++;
    for (const [i, c] of r.checks.entries()) {
      if (kind === 'control') counts.controls.push({ id: c.id, status: c.status });
      if (!c.rows.length) {
        assert.ok(['as-submitted', 'behavior', 'strict'].includes(kind), title + ' has no measurements');
        if (kind === 'as-submitted') assert.deepEqual([c.status, c.reason], ['inconclusive', 'inputs']);
        if (kind === 'behavior') assert.deepEqual([c.status, c.reason], ['mismatch', 'mismatch']);
        if (kind === 'strict')
          assert.ok(
            (c.status === 'inconclusive' && c.reason === 'baseline') ||
              (c.status === 'mismatch' && c.reason === 'mismatch'),
          );
        continue;
      }
      assert.ok(!['as-submitted', 'behavior'].includes(kind));
      assert.equal(c.observed.stdout, 'exact');
      assert.equal(c.tested, true);
      assert.equal(c.runs, 9);
      assert.deepEqual(
        c.rows.map((row) => row.metric),
        ['time', 'memory', 'cpu'],
      );
      assert.equal(c.status, combined(c.rows.map((row) => row.status)));
      for (const row of c.rows) {
        const limit = plan.workloads[i].maxIncreasePercent[row.metric] / 100;
        const actual = checkRow(row, limit);
        assert.ok(actual, title + ' requires all counters');
        // The CLI can keep a wider worker bound, never a narrower one.
        const tolerance = 1e-10;
        assert.ok(row.low <= actual.low + tolerance, title + ' lower endpoint');
        assert.ok(row.high >= actual.high - tolerance, title + ' upper endpoint');
        assert.ok(row.noise >= actual.noise - tolerance, title + ' control noise');
        if (actual.status !== row.status) assert.equal(row.status, 'inconclusive');
        if (actual.status !== row.status)
          counts.disagreements.push({
            title,
            task: c.id,
            metric: row.metric,
            actual: actual.status,
            reported: row.status,
          });
        counts.rows++;
      }
      counts.measurements += 27;
    }
  }
  const hist = runIds['semver-history'];
  assert.equal(hist.base, runIds['semver-control'].base);
  for (const prefix of ['', 'refined-']) {
    const pair = runIds['semver-' + prefix + 'recheck'];
    const repair = runIds['semver-' + prefix + 'repair'];
    const long = runIds['semver-long-' + prefix + 'recheck'];
    assert.equal(hist.base, pair.base);
    assert.equal(runIds['semver-repair'].base, repair.base);
    assert.equal(hist.policyHash, repair.policyHash);
    assert.equal(hist.policyHash, pair.policyHash);
    assert.equal(runIds['semver-long-control'].base, long.base);
    assert.equal(runIds['semver-long-control'].policyHash, long.policyHash);
    const patch = (kind) => bundle.reviews.find((r) => r.inputs.kind === kind).patch;
    assert.equal(patch(prefix + 'recheck'), patch('long-' + prefix + 'recheck'));
  }
  for (const name of ['attrs', 'shrink'])
    assert.equal(runIds[name + '-history'].base, runIds[name + '-control'].base);
  assert.notEqual(runIds['semver-long-control'].base, hist.base);
  return counts;
}
function collect(dirs) {
  const machines = [],
    reviews = [];
  let comparison, refinement;
  for (const dir of dirs) {
    assert.match(dir, /^review-[A-Za-z0-9_-]+$/);
    const folder = join(lab, dir),
      m = read(join(folder, 'machine.json'));
    machines.push(m);
    for (const { name, kind } of m.cases) {
      const path = join(folder, name + '-' + kind);
      const inputs = read(path + '-plan.json');
      const patch = inputs.patch ? readFileSync(path + '.patch', 'utf8') : undefined;
      if (kind === 'repair') comparison = read(join(folder, 'comparison.json'));
      if (kind === 'refined-repair') refinement = read(join(folder, 'refined-comparison.json'));
      reviews.push({ inputs, ...read(path + '.json'), patch });
    }
  }
  return { schema: 1, pins: digest(join(here, 'pins.json')), machines, comparison, refinement, reviews };
}
if (import.meta.main) {
  const [action, file, ...dirs] = process.argv.slice(2);
  assert.ok(['--verify', '--save'].includes(action));
  const result = action === '--verify' ? read(resolve(file)) : collect(dirs);
  console.log(JSON.stringify(check(result), null, 2));
  if (action === '--save') {
    assert.match(file, /^[a-zA-Z0-9-]+\.json$/);
    write(lab, file, json(result));
  }
}
