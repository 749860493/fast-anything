import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { check } from '../scripts/qa/field/evidence.mjs';
import { followUp, pins } from '../scripts/qa/field/prepare.mjs';

const archive = new URL('../scripts/qa/field/results.json', import.meta.url);
const read = () => JSON.parse(readFileSync(archive, 'utf8'));
const get = (bundle, project, kind = 'history') =>
  bundle.reviews.find(({ inputs }) => inputs.project === project && inputs.kind === kind);
const first = (b) => get(b, 'semver').report.checks[0].rows[0];

test('the field archive matches the recorded study and its independent recount', () => {
  const bundle = read();
  const totals = check(bundle);
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  assert.ok(readFileSync(new URL('README.md', archive), 'utf8').includes(digest));
  assert.equal(totals.reviews, 17);
  assert.equal(totals.controls.length, 5);
  assert.equal(totals.rows, 57);
  assert.equal(totals.measurements, 513);
  assert.deepEqual(
    totals.controls.map((c) => c.status),
    ['pass', 'inconclusive', 'pass', 'pass', 'pass'],
  );
  assert.deepEqual(totals.disagreements, [
    {
      title: 'shrink-history',
      task: 'shrink-scan',
      metric: 'memory',
      actual: 'pass',
      reported: 'inconclusive',
    },
  ]);
  const semver = get(bundle, 'semver').report;
  assert.equal(semver.status, 'regression');
  assert.equal(semver.diagnosis.id, 'semver-requests');
  const { file, line, name, calls } = semver.diagnosis.hotspot;
  assert.deepEqual(
    { file, line, name, calls },
    {
      file: 'functions/parse.js',
      line: 3,
      name: 'parse',
      calls: 2874 * 181,
    },
  );
  assert.equal(get(bundle, 'semver', 'behavior').report.status, 'mismatch');
  assert.equal(get(bundle, 'semver', 'repair').inputs.before, pins.projects.semver.after);
  assert.equal(get(bundle, 'semver', 'recheck').inputs.before, pins.projects.semver.before);
  for (const project of ['attrs', 'shrink']) {
    const submitted = get(bundle, project, 'as-submitted');
    assert.equal(submitted.report.checks[0].reason, 'inputs');
    assert.equal(submitted.report.protectedInput, true);
    assert.equal(get(bundle, project).report.protectedInput, false);
  }
  assert.equal(get(bundle, 'shrink', 'strict').report.checks[0].reason, 'baseline');
});

test('the long request test rejects the first proposal and accepts the revision without changing budgets', () => {
  const b = read();
  const field = (kind) => get(b, 'semver', kind);
  const control = field('long-control');
  const first = field('long-recheck');
  const revised = field('long-refined-recheck');
  for (const candidate of [first, revised]) {
    assert.equal(candidate.report.policyHash, control.report.policyHash);
    assert.equal(candidate.inputs.driver, control.inputs.driver);
    assert.equal(candidate.report.base, control.report.base);
    assert.equal(candidate.inputs.author, 'coding agent');
  }
  assert.equal(first.report.status, 'regression');
  assert.equal(revised.report.status, 'pass');
  assert.equal(field('refined-repair').report.status, 'pass');
  assert.equal(field('refined-recheck').report.status, 'inconclusive');
  assert.notEqual(first.patch, revised.patch);
  assert.equal(b.refinement.cases + b.refinement.coreCases, 86360);
});

test('the field verifier rejects changed samples, weakened bounds and incomplete controls', () => {
  for (const change of [
    (b) => {
      first(b).samples.base.pop();
    },
    (b) => {
      first(b).samples.control[0] = 0;
    },
    (b) => {
      first(b).after *= 2;
    },
    (b) => {
      first(b).low = first(b).change;
    },
    (b) => {
      first(b).noise = 0.00001;
    },
    (b) => {
      first(b).limit = 2;
    },
    (b) => {
      b.reviews.splice(b.reviews.indexOf(get(b, 'attrs', 'control')), 1);
    },
    (b) => {
      get(b, 'shrink', 'control').inputs.changed = [];
    },
    (b) => {
      get(b, 'shrink', 'strict').report.checks[0].reason = 'execution';
    },
    (b) => {
      get(b, 'semver').report.diagnosis.hotspot.file = 'another.js';
    },
  ]) {
    const bundle = read();
    change(bundle);
    assert.throws(() => check(bundle), assert.AssertionError);
  }
});

test('input identities, exact outputs, dry runs and independent patch evidence are mandatory', () => {
  for (const change of [
    (b) => {
      b.pins = '0'.repeat(64);
    },
    (b) => {
      b.machines[0].cases.reverse();
    },
    (b) => {
      get(b, 'attrs').inputs.driver = 'f'.repeat(64);
    },
    (b) => {
      get(b, 'attrs').report.checks[0].observed.stdout = 'empty';
    },
    (b) => {
      get(b, 'attrs', 'as-submitted').report.protectedInput = false;
    },
    (b) => {
      delete get(b, 'semver').inputs.preview.head;
    },
    (b) => {
      get(b, 'semver', 'repair').inputs.author = 'Fast Anything';
    },
    (b) => {
      get(b, 'semver', 'repair').patch += 'extra content';
    },
    (b) => {
      get(b, 'semver', 'recheck').inputs.before = pins.projects.semver.after;
    },
    (b) => {
      b.refinement.coreCases--;
    },
    (b) => {
      get(b, 'semver', 'long-refined-recheck').inputs.driver = get(
        b,
        'semver',
        'refined-recheck',
      ).inputs.driver;
    },
    (b) => {
      b.comparison.cases--;
    },
    (b) => {
      b.comparison.candidate = b.comparison.original;
    },
    (b) => {
      b.comparison.patch = '0'.repeat(64);
    },
  ]) {
    const bundle = read();
    change(bundle);
    assert.throws(() => check(bundle), assert.AssertionError);
  }
  assert.throws(() => followUp('function parse() {}'), assert.AssertionError);
});
