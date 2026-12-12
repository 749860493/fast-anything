import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dir, hash, repo } from '../scripts/qa/corpus/checkout.mjs';
import { median } from '../scripts/qa/corpus/measure.mjs';

const docs = join(repo, 'docs');
const data = join(docs, 'benchmarks');
const text = (name) => readFileSync(name, 'utf8').replaceAll('\r\n', '\n');
const json = (name) => JSON.parse(text(name));

test('the repository table is reproducible from the pinned drivers and raw rounds', () => {
  const report = join(data, 'repositories-windows-x64.json');
  const generated = execFileSync(process.execPath, [join(dir, 'summary.mjs'), report], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(generated.trim(), text(join(docs, 'repositories.md')).trim());
  const { results, meta } = json(report);
  const projects = json(join(dir, 'revisions.json'));
  assert.equal(results.length, projects.length);
  assert.equal(meta.projects.length, new Set(meta.projects).size);
  for (const row of results) {
    assert.equal(row.samples.length, 3 * meta.rounds);
    for (const s of row.samples) {
      assert.ok(s.ms > 0);
      assert.equal(s.output, true, row.id + ' ' + s.version + ' round ' + s.round);
      if (s.top) assert.ok(s.top.file && !s.top.file.startsWith('fa-workload.'));
    }
  }
});

test('each source benchmark preserves upstream coverage and agrees with raw timings', () => {
  const projects = json(join(dir, 'revisions.json'));
  const proofs = readdirSync(data).filter((name) => /^(zod|vue)-.*-windows-x64\.json$/.test(name));
  assert.ok(proofs.length >= 3);
  for (const file of proofs) {
    const proof = json(join(data, file));
    const task = projects.find((t) => t.repo === proof.project);
    assert.equal(proof.commit, task.hash);
    assert.match(proof.types.compiler, /^\d+\.\d+\.\d+$/);
    assert.ok(proof.types.entrypoints.includes(proof.focus.file));
    assert.deepEqual(proof.types.original, proof.types.candidate);
    assert.ok(proof.types.original.files > 0);
    assert.match(proof.types.original.sha256, /^[a-f0-9]{64}$/);
    const driver = text(join(dir, 'drivers', task.id + '.mjs')).trimEnd() + '\n';
    assert.equal(proof.driverSha256, hash(driver));
    assert.match(proof.patchSha256, /^[a-f0-9]{64}$/);
    assert.ok(proof.replay.recorded > 0 && proof.replay.heldOut > 0);
    assert.equal(proof.replay.caught, proof.replay.mutants);
    const { original, candidate } = proof.upstream;
    assert.deepEqual(candidate, original);
    assert.equal(original.passed, original.tests);
    assert.ok(original.passed > 0);
    for (const t of [proof.timing, ...proof.initial.map((x) => x.timing).filter(Boolean)]) {
      const { base, trial, control } = t.samples;
      assert.equal(base.length, trial.length);
      assert.equal(base.length, control.length);
      assert.ok([...base, ...trial, ...control].every((n) => Number.isFinite(n) && n > 0));
      assert.equal(median(base), t.before);
      assert.equal(median(trial), t.after);
      assert.ok(Math.abs(t.before / t.after - t.speedup) < 1e-8);
    }
    if (proof.verdict === 'keep') {
      assert.ok(proof.timing.low > Math.max(1 + proof.timing.noise, 1 / (1 - proof.timing.minGain)));
      assert.ok(proof.timing.speedup > 1);
    }
    if (proof.differential) {
      assert.deepEqual(proof.differential.map((x) => x.mode).sort(), ['development', 'production']);
      for (const mode of proof.differential) assert.ok(mode.count > 0 && /^[a-f0-9]{64}$/.test(mode.hash));
    }
  }
});

test('offline examples show the measured decisions and every timed sample without local paths', () => {
  for (const [page, dataFile] of [
    ['zod-source', 'zod-confirmation'],
    ['vue', 'vue-custom'],
    ['vue-pairs', 'vue-pairs'],
  ]) {
    const evidence = json(join(data, dataFile + '-windows-x64.json'));
    const html = text(join(docs, 'benchmark-' + page + '.html'));
    const t = evidence.timing;
    assert.equal(html.includes('Verified gain'), evidence.verdict === 'keep');
    assert.match(html, /Required lower bound/);
    assert.ok(html.includes('<h1>' + evidence.focus.name + '</h1>'));
    assert.equal(
      html.match(/<i title=/g)?.length,
      t.samples.base.length + t.samples.trial.length + t.samples.control.length,
    );
    assert.ok(html.includes(t.speedup.toFixed(2) + '×'));
    for (const group of Object.values(t.samples)) {
      for (const value of group) assert.ok(html.includes((value * 1000).toFixed(1) + ' ms'));
    }
    assert.doesNotMatch(
      html,
      /(?:file:\/\/|[a-z]:[\\/](?:Users|Documents)[\\/]|\.fast-anything[\\/]|<script[^>]+src=)/i,
    );
  }
});
