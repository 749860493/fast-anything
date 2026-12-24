import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { enforceLimits } from '../dist/limits.js';
import { experiments, objective, searchSettings } from '../dist/optimizer.js';
import { rankWithMemory } from '../dist/performance-memory.js';
import { plan } from '../dist/planner.js';
import { Vault } from '../dist/workspace.js';

const root = mkdtempSync(join(tmpdir(), 'fa memory '));
process.env.FAST_ANYTHING_HOME = join(root, 'vault');
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const date = (ms) => new Date(Date.now() - ms).toISOString();
const samples = (before, after) => ({
  base: Array(3).fill(before),
  control: Array(3).fill(before),
  trial: Array(3).fill(after),
});

function fixture(settings = {}) {
  const vault = new Vault(mkdtempSync(join(root, 'project-')));
  const request = { mode: 'native', argv: ['node', 'private driver.mjs', 'private-input'], ...settings };
  const hot = ['reduce-append', 'split-prefix', 'index-membership'].map((id, i) => ({
    symbol: { file: 'app.mjs', name: 'work' + i, line: 10 * i + 1 },
    self: 3 - i,
    total: 3 - i,
    share: (3 - i) / 6,
    calls: 10,
    distinct: 10,
    pure: true,
    known: true,
    rewrites: [{ id, strategy: id, line: 10 * i + 2, title: id, reason: 'measured' }],
  }));
  const scan = {
    level: 'replay',
    command: request.argv.join(' '),
    workload: 'main',
    checks: ['test'],
    tests: true,
    runs: 3,
    gain: 0.03,
    issues: [],
    notes: [],
    ports: false,
    hot,
  };
  const current = {
    id: vault.reserve(),
    root: vault.root,
    created: date(0),
    tree: 'a'.repeat(40),
    commit: 'b'.repeat(40),
    execution: { argv: [...request.argv], test: ['node', 'check.mjs'] },
    request,
    scan,
    objective: objective(request),
    attempts: [],
    comparison: [],
  };
  const queue = experiments(scan, vault.root, request, plan(scan, vault.root, request));
  assert.equal(queue.length, 4);
  const prior = (...outcomes) => {
    const saved = structuredClone(current);
    saved.id = vault.reserve();
    saved.commit = 'c'.repeat(40);
    saved.created = date(60000);
    for (const [pos, status] of outcomes) {
      const { choice, plan } = structuredClone(queue[pos]);
      const { goal, slowdown } = saved.objective;
      const after = status === 'keep' ? 1 : 4;
      const speedup = 2 / after;
      const timing = {
        goal,
        maxSlowdown: slowdown,
        before: 2,
        after,
        speedup,
        low: speedup,
        high: speedup,
        memoryRatio: 1,
        minGain: 0.03,
        noise: 0.005,
        samples: samples(2, after),
      };
      if (goal === 'memory') {
        timing.memoryRatio = 0.5;
        timing.resources = {
          memory: {
            unit: 'bytes',
            before: 100,
            after: 50,
            ratio: 0.5,
            saving: 0.5,
            low: 2,
            high: 2,
            noise: 0.005,
            samples: samples(100, 50),
          },
        };
      }
      const result = {
        status,
        level: 'replay',
        replay: { recorded: 10 },
        observed: { stdout: 'exact', files: 0, state: 0 },
        reason: status === 'keep' ? 'gain clears noise and minimum gain' : 'slower than baseline',
        timing,
      };
      enforceLimits(saved.objective, result);
      const id = 'a' + (saved.attempts.length + 1);
      saved.attempts.push({
        id,
        choice,
        focus: plan.focus,
        additional: plan.additional,
        implementation: 'builtin',
        result,
        objective: structuredClone(saved.objective),
        reviewPlan: structuredClone(saved.reviewPlan),
        verifiedAt: date(30000),
        patch: 'd'.repeat(64),
        paths: ['app.mjs'],
        files: { 'app.mjs': ['e'.repeat(64), 'f'.repeat(64)] },
      });
      saved.comparison.push(id);
    }
    return saved;
  };
  return { vault, queue, current, prior, rank: () => rankWithMemory(vault, current, queue) };
}

test('real Vault history orders fresh planner experiments without reusing a result or changing the input', () => {
  const { vault, queue, current, prior, rank } = fixture();
  const saved = prior([0, 'rejected'], [2, 'keep']);
  vault.save(saved);
  vault.save(current);
  const names = readdirSync(vault.home);
  const file = join(vault.dir(saved.id), 'session.json');
  const bytes = readFileSync(file);
  const original = structuredClone({ current, queue });
  const ranked = rank();
  assert.deepEqual(ranked.queue, [queue[2], queue[1], queue[3], queue[0]]);
  assert.equal(ranked.queue[0], queue[2]);
  assert.deepEqual(ranked.memory, { sessions: 1, kept: 1, rejected: 1, matched: 2, moved: 3 });
  assert.deepEqual({ current, queue }, original);
  assert.deepEqual(readdirSync(vault.home), names);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(rank(), ranked);
});

test('one vote per experiment per session, stable ties and more weight for repeated outcomes', () => {
  const { vault, prior, rank, queue } = fixture();
  vault.save(prior([3, 'rejected'], [3, 'keep'], [1, 'keep']));
  vault.save(prior([3, 'keep'], [1, 'rejected'], [2, 'keep']));
  const ranked = rank();
  assert.deepEqual(ranked.queue, [queue[3], queue[2], queue[0], queue[1]]);
  assert.deepEqual(ranked.memory, { sessions: 2, kept: 4, rejected: 1, matched: 3, moved: 4 });
});

test('a longer automatic measurement can confirm the original order at another budget', () => {
  const { vault, prior, rank, queue } = fixture({ budget: 120, limit: 1 });
  const saved = prior([0, 'keep']);
  saved.request.limit = 3;
  saved.request.budget = 500;
  const t = saved.attempts[0].result.timing;
  t.extendedFrom = 3;
  for (const series of Object.values(t.samples)) series.push(...series);
  vault.save(saved);
  assert.deepEqual(rank(), {
    queue,
    memory: { sessions: 1, kept: 1, rejected: 0, matched: 1, moved: 0 },
  });
  delete t.extendedFrom;
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
});

test('a speed gain can still lose priority after an independently checked limit violation', () => {
  const { vault, prior, rank, queue } = fixture({ maxTime: '500ms' });
  const saved = prior([0, 'keep']);
  const { result } = saved.attempts[0];
  assert.equal(result.status, 'rejected');
  vault.save(saved);
  assert.deepEqual(rank(), {
    queue: [queue[1], queue[2], queue[3], queue[0]],
    memory: { sessions: 1, kept: 0, rejected: 1, matched: 1, moved: 4 },
  });
  result.timing.limits.checks[0].observedMax = 4;
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
});

test('ordered objectives and the reviewed plan must agree in the session, search and attempt', () => {
  const { current, vault, prior, rank, queue } = fixture({ objectives: ['speed', 'memory', 'cpu'] });
  current.reviewPlan = {
    checks: 'fast-checks.json',
    planHash: 'a'.repeat(64),
    inputs: [],
    steps: [{ id: 'size', kind: 'size' }],
  };
  current.search = {
    ...searchSettings(current.request),
    objectives: [...current.request.objectives],
    reviewPlan: structuredClone(current.reviewPlan),
  };
  const saved = prior([1, 'keep']);
  saved.attempts[0].result.suite = {
    path: 'fast-checks.json',
    planHash: current.reviewPlan.planHash,
    exitCode: 0,
    status: 'pass',
    results: [{ id: 'size', kind: 'size', status: 'pass' }],
  };
  vault.save(saved);
  assert.equal(rank().memory.kept, 1);
  for (const edit of [
    (s) => delete s.attempts[0].result.suite,
    (s) => (s.attempts[0].result.suite.results = []),
    (s) => (s.reviewPlan.planHash = 'b'.repeat(64)),
    (s) => delete s.search.reviewPlan,
    (s) => delete s.attempts[0].reviewPlan,
    (s) => (s.search.objectives = ['speed', 'cpu', 'memory']),
    (s) => (s.search.objectives = s.request.objectives = ['speed', 'cpu']),
    (s) => (s.search.goal = 'memory'),
  ]) {
    const changed = structuredClone(saved);
    edit(changed);
    vault.save(changed);
    assert.deepEqual(rank(), { queue }, String(edit));
  }
});

test('fixed scope, editor, opt-out and replay selections bypass history altogether', () => {
  const { vault, current, rank, queue, prior } = fixture();
  vault.save(prior([2, 'keep']));
  let reads = 0;
  const load = vault.load.bind(vault);
  vault.load = (id) => {
    reads++;
    return load(id);
  };
  const request = current.request;
  for (const edit of [
    { focus: 'work0' },
    { also: ['work2'] },
    { bundle: true },
    { target: 'rust' },
    { mode: 'port' },
    { strategy: 'index-membership' },
    { agent: 'editor' },
    { calls: true },
    { noMemory: true },
    { session: current.id },
    { goal: 'size' },
    { goal: 'cost' },
  ]) {
    current.request = { ...request, ...edit };
    assert.deepEqual(rank(), { queue }, JSON.stringify(edit));
  }
  current.request = request;
  current.scan.callReplay = { target: current.scan.hot[0].symbol };
  assert.deepEqual(rank(), { queue });
  assert.equal(reads, 0);
});

test('stale measurements and changed trees, commands, checks, objectives or exact edits are ignored', () => {
  const { vault, queue, current, prior, rank } = fixture();
  const old = prior([0, 'rejected']);
  for (const change of [
    (s) => (s.id = current.id),
    (s) => (s.root += '-other'),
    (s) => (s.tree = 'f'.repeat(40)),
    (s) => (s.created = date(31 * 86400000)),
    (s) => (s.attempts[0].verifiedAt = date(-60000)),
    (s) => (s.request.noMemory = true),
    (s) => (s.request.argv = ['node', 'private', 'driver.mjs', 'private-input']),
    (s) => (s.execution.test = ['node', 'other.mjs']),
    (s) => (s.execution.build = ['npm', 'run', 'build']),
    (s) => (s.scan.workload = 'other'),
    (s) => (s.scan.level = 'workload'),
    (s) => (s.scan.stdoutPolicy = { mode: 'ignore' }),
    (s) => (s.scan.gain = 0.01),
    (s) => (s.request.runs = 4),
    (s) => (s.request.profileCommand = ['custom']),
    (s) => (s.objective.goal = 'balanced'),
    (s) => (s.attempts[0].objective.maxTime = '5s'),
    (s) => (s.attempts[0].choice.rewrite.line += 1),
    (s) => (s.attempts[0].additional[0].focus.line += 1),
    (s) => (s.attempts[0].runtime = { file: 'emitted.js', name: 'run', line: 1 }),
    (s) => (s.comparison = []),
  ]) {
    const saved = structuredClone(old);
    change(saved);
    vault.save(saved);
    assert.deepEqual(rank(), { queue }, String(change));
  }
});

test('an unfinished, unsupported or contradictory verdict is never a performance vote', () => {
  const { vault, prior, rank, queue } = fixture();
  const old = prior([1, 'rejected']);
  for (const change of [
    (a) => delete a.result.timing,
    (a) => delete a.verifiedAt,
    (a) => delete a.patch,
    (a) => delete a.files,
    (a) => (a.result.replay.recorded = 0),
    (a) => (a.implementation = 'editor'),
    (a) => (a.implementation = 'custom'),
    (a) => (a.result.status = 'inconclusive'),
    (a) => (a.result.status = 'keep'),
    (a) => (a.result.timing.samples.trial = [4, 4]),
    (a) => (a.result.timing.samples.control[2] = null),
    (a) => (a.result.timing.recheck = { agrees: false }),
    (a) => (a.result.timing.before = 3),
    (a) => (a.result.timing.high = 1.1),
    (a) => (a.result.timing.goal = 'balanced'),
    (a) => (a.result.timing.maxSlowdown = 1),
  ]) {
    const saved = structuredClone(old);
    change(saved.attempts[0]);
    vault.save(saved);
    assert.deepEqual(rank(), { queue }, String(change));
  }
});

test('memory-first slots stay reserved, requiring complete resource and hard limit evidence', () => {
  const { vault, prior, rank, queue } = fixture({ goal: 'memory', maxTime: '3s' });
  const saved = prior([3, 'keep'], [2, 'keep']);
  vault.save(saved);
  const ranked = rank();
  assert.deepEqual(ranked.queue, [queue[2], queue[0], queue[1], queue[3]]);
  assert.deepEqual(ranked.memory, { sessions: 1, kept: 2, rejected: 0, matched: 2, moved: 3 });
  saved.attempts[1].result.timing.resources.memory.samples.trial.pop();
  saved.attempts[0].result.timing.limits.status = 'exceeded';
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
});

test('corrupt, oversized and linked sessions cannot block valid history or exceed the read budget', () => {
  const { vault, prior, rank, queue } = fixture();
  assert.deepEqual(rank(), { queue });
  const valid = prior([1, 'keep']);
  vault.save(valid);
  const broken = join(vault.dir(vault.reserve()), 'session.json');
  writeFileSync(broken, '{');
  const oversized = join(vault.dir(vault.reserve()), 'session.json');
  writeFileSync(oversized, '');
  truncateSync(oversized, 4 * 1024 * 1024 + 1);
  const linked = { ...valid, id: 'linked' };
  const external = mkdtempSync(join(root, 'linked-'));
  writeFileSync(join(external, 'session.json'), JSON.stringify(linked));
  symlinkSync(external, vault.dir(linked.id), 'junction');
  const stored = prior([0, 'keep']);
  stored.attempts = [null];
  vault.save(stored);
  const reads = [];
  const load = vault.load.bind(vault);
  vault.load = (id) => {
    reads.push(id);
    return load(id);
  };
  assert.deepEqual(rank().memory, { sessions: 1, kept: 1, rejected: 0, matched: 1, moved: 2 });
  assert.equal(reads.includes('linked'), false);
  assert.equal(
    reads.some((id) => join(vault.dir(id), 'session.json') === oversized),
    false,
  );
  for (let i = 0; i < 20; i++) vault.save(prior([2, 'keep']));
  reads.length = 0;
  rank();
  assert.ok(reads.length <= 16);
});

test('a re-verified draft is not built-in evidence, even with a built-in label', () => {
  const { vault, prior, rank, queue } = fixture();
  const saved = prior([1, 'keep']);
  vault.save(saved);
  assert.equal(rank().memory.kept, 1);
  // Budget stop before the patch was sealed, then a manual verify of the edit folder.
  saved.attempts[0].previous = [
    { implementation: 'builtin', result: { status: 'inconclusive', reason: 'Verification cancelled.' } },
  ];
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
  saved.attempts[0].previous = [];
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
});

test('reserved folders without a session cannot crowd out history, within a fixed probe count', () => {
  const { vault, prior, rank, queue } = fixture();
  vault.save(prior([1, 'keep']));
  const empty = (i) => mkdirSync(vault.dir('z'.repeat(40) + '-' + String(i).padStart(2, '0')));
  for (let i = 0; i < 16; i++) empty(i);
  const reads = [];
  const load = vault.load.bind(vault);
  vault.load = (id) => {
    reads.push(id);
    return load(id);
  };
  assert.deepEqual(rank().memory, { sessions: 1, kept: 1, rejected: 0, matched: 1, moved: 2 });
  assert.equal(reads.length, 1);
  for (let i = 16; i < 96; i++) empty(i);
  reads.length = 0;
  assert.deepEqual(rank(), { queue });
  assert.equal(reads.length, 0);
});

test(
  'sessions owned by another account are never read',
  { skip: typeof process.getuid !== 'function' },
  (t) => {
    const { vault, prior, rank, queue } = fixture();
    vault.save(prior([1, 'keep']));
    assert.equal(rank().memory.kept, 1);
    const me = process.getuid();
    t.mock.method(process, 'getuid', () => me + 1);
    let reads = 0;
    const load = vault.load.bind(vault);
    vault.load = (id) => {
      reads++;
      return load(id);
    };
    assert.deepEqual(rank(), { queue });
    assert.equal(reads, 0);
  },
);

test('a record that fails while being read contributes no partial votes', () => {
  const { vault, prior, rank, queue } = fixture();
  const saved = prior([1, 'keep'], [2, 'rejected']);
  vault.save(saved);
  const whole = rank().memory;
  assert.equal(whole.kept, 1);
  assert.equal(whole.rejected, 1);
  // The damaged attempt is older or newer than the valid one. Neither order may vote.
  for (const pos of [0, 1]) {
    const damaged = structuredClone(saved);
    damaged.attempts[pos].result.timing.samples = null;
    vault.save(damaged);
    assert.deepEqual(rank(), { queue }, 'damaged attempt ' + pos);
  }
});

test('verdicts recorded by another engine version are not reused', () => {
  const { vault, current, prior, rank, queue } = fixture();
  current.engine = '4.0.0';
  const saved = prior([1, 'keep']);
  vault.save(saved);
  assert.equal(rank().memory.kept, 1);
  saved.engine = '3.9.0';
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
  delete saved.engine;
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
});
test('resumed and scope-locked searches cannot train future rankings', () => {
  const { vault, prior, rank, queue } = fixture();
  const saved = prior([1, 'keep']);
  saved.memoryEligible = false;
  vault.save(saved);
  assert.deepEqual(rank(), { queue });
});
