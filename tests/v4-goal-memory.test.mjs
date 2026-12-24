import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan } from '../dist/planner.js';
import { guide } from '../dist/guidance.js';
import { priorities } from '../dist/insights.js';
import { experiments } from '../dist/optimizer.js';
import { measuredRows, renderResources } from '../dist/measurements.js';
import { resourceLimits } from '../dist/limits.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cpSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Engine } from '../dist/engine.js';
import { symbolId } from '../dist/model.js';

const rule = (id, line) => ({ id, line, strategy: 'algorithm', title: id, reason: 'candidate' });
function measured(name, share, ...edits) {
  return {
    symbol: { name, file: 'source.ts', line: 1 },
    pure: true,
    known: true,
    sampled: true,
    total: share,
    self: share,
    share,
    calls: share > 0 ? 1 : 0,
    distinct: 1,
    rewrites: edits.map((id, i) => rule(id, 10 + i)),
  };
}
function scanOf(...hot) {
  return { level: 'replay', hot, notes: [], issues: [], ports: false, links: {} };
}
const memory = { mode: 'native', goal: 'memory' };
const speed = { mode: 'native', goal: 'speed' };
const root = process.cwd();
test('a memory search tries storage removal before a cache, even when CPU samples point at the cache', () => {
  const scan = scanOf(
    measured('slow', 0.97, 'lookup-join'),
    measured('parse', 0.01, 'membership', 'split-count'),
    measured('cold', 0, 'stream-sum'),
  );
  const original = structuredClone(scan);
  const cpu = plan(scan, root, speed);
  assert.equal(cpu.focus.name, 'slow');
  const lean = plan(scan, root, memory);
  assert.equal(lean.focus.name, 'parse');
  assert.equal(lean.choices[0].rewrite.id, 'split-count');
  assert.match(lean.reason, /temporary storage/);
  assert.equal(lean.choices[0].strategy, 'algorithm-11');
  const queue = experiments(scan, root, { ...memory, limit: 1 }, lean);
  assert.equal(queue[0].choice.rewrite.id, 'split-count');
  assert.equal(queue[0].plan.additional, undefined);
  assert.ok(!queue.some((x) => x.plan.focus.name === 'cold'));
  assert.deepEqual(scan, original);
  const action = guide({
    action: 'plan',
    session: 'trial',
    plan: lean,
    objective: { goal: 'memory', slowdown: 0.03, maxTime: '1s' },
  }).actions[0];
  assert.equal(action.args.goal, 'memory');
  assert.equal(action.args.slowdown, 0.03);
  assert.equal(action.args.maxTime, '1s');
  assert.match(action.argv.join(' '), /--goal memory --max-slowdown 3 --max-time 1s/);
  const reviewed = plan(scan, root, action.args);
  assert.equal(reviewed.choices.find((c) => c.strategy === action.args.strategy).rewrite.id, 'split-count');
  assert.equal(plan(scan, root, { ...memory, focus: 'slow' }).focus.name, 'slow');
  assert.equal(plan(scan, root, { ...memory, strategy: 'algorithm' }).focus.name, 'slow');
  assert.deepEqual(priorities(scan), priorities(scan, { goal: 'balanced' }));
});

test('memory bundles use measured allocation evidence, preserve mapped source names and exclude unrelated cache edits', () => {
  const big = measured('readRows', 0.01, 'lookup-join', 'python-split-count');
  big.runtime = { file: 'built.js', line: 22, name: 'readRows' };
  const small = measured('readSuffix', 0.2, 'membership', 'split-suffix');
  const scan = scanOf(measured('sortKeys', 0.6, 'group-join'), small, big);
  scan.links[symbolId(big.runtime)] = {
    patterns: [],
    callees: [],
    effects: [],
    sites: [],
    io: [],
    allocation: { bytes: 400000, count: 11 },
  };
  const first = plan(scan, root, memory);
  assert.equal(first.focus.name, 'readRows');
  const joint = experiments(scan, root, memory, first)[0];
  assert.equal(joint.choice.rewrite.id, 'python-split-count');
  assert.deepEqual(
    joint.plan.additional.map((row) => row.rewrite.id),
    ['split-suffix'],
  );
  const manual = plan(scan, root, { ...memory, focus: 'sortKeys', also: ['readRows'] });
  assert.equal(manual.additional[0].rewrite.id, 'python-split-count');
  assert.equal(manual.additional[0].runtime.file, 'built.js');
  const action = guide({
    action: 'plan',
    session: 'trial',
    plan: joint.plan,
    objective: { goal: 'memory' },
  }).actions[0];
  assert.equal(action.tool, 'fast_go');
  const reviewed = plan(scan, root, action.args);
  assert.deepEqual(reviewed.additional, joint.plan.additional);
  assert.equal(
    reviewed.choices.find((c) => c.strategy === action.args.strategy).rewrite.id,
    joint.choice.rewrite.id,
  );
});

test('memory plans try a unique allocation without CPU samples alone and skip ambiguous names', () => {
  const dup = measured('parse', 0.6, 'split-count');
  const other = structuredClone(dup);
  other.symbol.line = 20;
  const cold = measured('countRows', 0, 'split-count');
  const scan = scanOf(
    dup,
    other,
    measured('hash', 0.3, 'membership'),
    cold,
    measured('readName', 0.05, 'split-suffix'),
    measured('readGroup', 0.04, 'split-prefix'),
  );
  scan.links[symbolId(cold.symbol)] = {
    allocation: { bytes: 800000, count: 1 },
    effects: [],
    patterns: [],
    sites: [],
    callees: [],
    io: [],
  };
  const first = plan(scan, root, memory);
  assert.equal(first.focus.name, 'countRows');
  const queue = experiments(scan, root, memory, first);
  assert.equal(queue[0].plan.focus.name, 'countRows');
  assert.equal(queue[0].plan.additional, undefined);
  assert.ok(!queue.some(({ plan }) => plan.focus.name === 'parse'));
  assert.throws(() => plan(scanOf(dup, other), root, memory), /unique memory target/);
});

test(
  'read-only memory planning passes the objective and limits to go without modifying a saved scan',
  { timeout: 90000 },
  async (t) => {
    const box = mkdtempSync(join(tmpdir(), 'fa goal memory '));
    const project = join(box, 'sample');
    const home = process.env.FAST_ANYTHING_HOME;
    process.env.FAST_ANYTHING_HOME = join(box, 'home');
    t.after(() => {
      if (home === undefined) delete process.env.FAST_ANYTHING_HOME;
      else process.env.FAST_ANYTHING_HOME = home;
      rmSync(box, { recursive: true, force: true, maxRetries: 5 });
    });
    cpSync(join(root, 'examples', 'v4-memory'), project, { recursive: true });
    const engine = new Engine(project);
    const session = (await engine.execute('scan', {})).session;
    const file = join(engine.vault.dir(session), 'session.json');
    const previous = readFileSync(file);
    const preview = await engine.execute('plan', {
      session,
      ...memory,
      slowdown: 0.04,
      maxMemory: '512MiB',
    });
    assert.equal(preview.outcome, 'planned');
    assert.equal(preview.actions[0].tool, 'fast_go');
    assert.equal(preview.actions[0].args.maxMemory, '512MiB');
    assert.equal(preview.actions[0].args.slowdown, 0.04);
    assert.equal(preview.actions[0].args.goal, 'memory');
    assert.equal(preview.plan.choices[0].rewrite.id, 'stream-sum');
    assert.deepEqual(readFileSync(file), previous);
    assert.equal((await engine.execute('status', { session })).objective, undefined);
  },
);

test(
  'a short Python call can be discovered between CPU samples while its unused neighbor is ignored',
  { timeout: 90000 },
  async (t) => {
    const python = ['python', 'python3'].find(
      (bin) =>
        spawnSync(bin, ['-I', '-c', 'import sys; sys.exit(sys.version_info < (3,9))'], {
          windowsHide: true,
          timeout: 4000,
        }).status === 0,
    );
    if (!python) return t.skip('requires Python 3.9 or later');
    const box = mkdtempSync(join(tmpdir(), 'fa fast allocation '));
    const project = join(box, 'sample');
    const home = process.env.FAST_ANYTHING_HOME;
    process.env.FAST_ANYTHING_HOME = join(box, 'home');
    t.after(() => {
      if (home === undefined) delete process.env.FAST_ANYTHING_HOME;
      else process.env.FAST_ANYTHING_HOME = home;
      rmSync(box, { recursive: true, force: true, maxRetries: 5 });
    });
    mkdirSync(project);
    writeFileSync(
      join(project, 'fields.py'),
      "def parts(text):\n    return len(text.split('/'))\n\ndef unused(text):\n    return len(text.split(','))\n",
    );
    writeFileSync(join(project, 'run.py'), "from fields import parts\nprint(parts('one/two/three'))\n");
    const engine = new Engine(project);
    const preview = await engine.execute('scan', { argv: [python, 'run.py'], alloc: true });
    const scan = engine.vault.load(preview.session).scan;
    const row = scan.hot.find((h) => h.symbol.name === 'parts');
    assert.equal(row?.calls, 1, JSON.stringify(scan.hot));
    assert.equal(row?.rewrites?.[0]?.id, 'python-split-count');
    assert.ok(!scan.hot.some((h) => h.symbol.name === 'unused'));
    if (row.sampled === false) {
      assert.equal(row.pure, false);
      assert.equal(row.distinct, null);
      assert.equal(row.self, 0);
    }
    const planned = await engine.execute('plan', { session: preview.session, ...memory });
    assert.equal(planned.plan.focus.name, 'parts');
    assert.equal(planned.plan.choices[0].rewrite.id, 'python-split-count');
  },
);

test('resident RAM stays a direct-process diagnostic even when job memory changes in the opposite direction', () => {
  const memory = { unit: 'bytes', median: 110, samples: [100, 110, 120] };
  const resident = { unit: 'bytes', median: 15, samples: [10, 15, 20] };
  const r = { samples: [1, 1, 1], seconds: 1, runs: 3, scope: {}, metrics: { memory, resident } };
  const text = renderResources(r);
  assert.match(text, /Peak RAM \(direct\).*15 B/);
  assert.match(text, /committed memory across the Windows job/);
  const limits = resourceLimits({ maxMemory: '100B' }, r);
  assert.equal(limits.status, 'exceeded');
  assert.equal(limits.checks[0].observedMax, 120);
  const data = measuredRows({
    goal: 'memory',
    resources: {
      memory: { unit: 'bytes', before: 100, after: 120, saving: -0.2 },
      resident: { unit: 'bytes', before: 20, after: 10, saving: 0.5 },
    },
  });
  assert.equal(data.find((r) => r.selected).key, 'memory');
  assert.equal(data.find((r) => r.key === 'resident').selected, false);
  assert.equal(data.find((r) => r.key === 'resident').change, '50.0% less');
  assert.doesNotMatch(renderResources({ ...r, metrics: { memory, resident: null } }), /Peak RAM/);
});
