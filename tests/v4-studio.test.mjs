import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { Vault } from '../dist/workspace.js';
import { record, studio } from '../dist/studio.js';
import { trialPlots, resourcePlots, validStoredPlots } from '../dist/studio/plots.js';

const root = mkdtempSync(join(tmpdir(), 'fa studio v4 '));
process.env.FAST_ANYTHING_HOME = join(root, 'store');
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const create = (name) => {
  const dir = join(root, name);
  mkdirSync(dir);
  return new Vault(dir);
};
function view(v) {
  const summary = studio(v);
  const html = readFileSync(summary.path, 'utf8');
  const match = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/);
  assert.ok(match);
  return { summary, html, data: JSON.parse(match[1]) };
}

test('offline dashboard excludes arguments, environment, request bodies and code, and safely encodes names', () => {
  const v = create('sensitive');
  const id = v.reserve(),
    payload = '</script><img src=x onerror=alert(1)>\u2028',
    secret = 'FA_TEST_PRIVATE_TOKEN';
  const focus = { name: payload, file: 'file.ts', line: 15 };
  const a = {
    id: 'a1',
    focus,
    choice: { language: 'typescript', kind: 'local', strategy: 'cache' },
    implementation: 'custom',
    result: {
      status: 'keep',
      reason: secret,
      timing: {
        low: 2,
        high: 3,
        before: 0.4,
        after: 0.15,
        speedup: 2.5,
        memoryRatio: 1.04,
        samples: { base: [0.4], trial: [0.15], control: [0.4] },
      },
    },
  };
  v.save({
    id,
    root: v.root,
    created: new Date().toISOString(),
    request: { argv: ['node', secret], workload: payload },
    execution: { argv: [secret] },
    scan: {
      command: secret,
      hot: [{ symbol: focus, known: true, self: 0.3, share: 0.6 }],
      level: 'replay',
      seconds: 0.5,
      files: 1,
    },
    attempts: [a],
  });
  record(v, {
    action: 'service',
    service: {
      requests: 3,
      requestsPerSecond: 32,
      medianMs: 2,
      p95Ms: 5,
      concurrency: 1,
      startupMs: 42,
      body: secret,
      headers: { key: secret },
      routes: [{ name: payload, method: 'GET', status: 200, medianMs: 2, p95Ms: 5, body: secret }],
    },
  });
  const { summary, html, data } = view(v);
  assert.equal(summary.verified, 1);
  assert.equal(summary.sessions, 1);
  assert.equal(summary.checks, 1);
  assert.equal(html.includes(secret), false);
  assert.equal(html.includes(payload), false);
  assert.ok(!/<script[^>]+src=/.test(html));
  assert.equal(data.items.find((t) => t.kind === 'optimization').hot[0].label, payload);
  assert.equal(data.items.find((t) => t.kind === 'optimization').winner, 'a1');
  assert.equal(data.items.find((t) => t.kind === 'service').rows[3].label, 'GET ' + payload);
});

test('individual runs cover the selected goal, time, controls and zero I/O without private fields', () => {
  const rows = { base: [2, 1, 3], control: [3, 2, 1], trial: [1, 0, 1], secret: 'PRIVATE' };
  const charts = trialPlots({
    goal: 'vram',
    samples: { ...rows, trial: [1, 1, 1] },
    resources: {
      vram: { unit: 'bytes', samples: { ...rows, trial: [1, 1, 1] } },
      cpu: { unit: 'seconds', samples: { ...rows, trial: [2, 3] } },
      read: { unit: 'bytes', samples: rows },
      write: { unit: 'bytes', samples: { ...rows, base: [1, NaN, 3] } },
    },
    limits: { checks: [{ metric: 'read', unit: 'bytes', limit: 0, status: 'exceeded' }] },
  });
  assert.deepEqual(
    charts.map((c) => c.key),
    ['vram', 'elapsed', 'read'],
  );
  assert.deepEqual(charts[2].values, [
    [2, 1, 3],
    [3, 2, 1],
    [1, 0, 1],
  ]);
  assert.equal(charts[2].limit, 0);
  assert.doesNotMatch(JSON.stringify(charts), /PRIVATE/);
});

test('a saved measurement shows exact complete readings and never promotes direct GPU diagnostics', () => {
  const v = create('charts');
  const resources = {
    runs: 3,
    samples: [2, 1, 3],
    seconds: 2,
    scope: {},
    metrics: {
      memory: { unit: 'bytes', median: 80, samples: [64, 256, 80], secret: 'PRIVATE' },
      gpu: null,
    },
    directGpu: { gpu: { unit: 'milliseconds', median: 24, samples: [21, 24, 28] } },
    limits: {
      status: 'exceeded',
      checks: [
        {
          metric: 'memory',
          unit: 'bytes',
          limit: 80,
          status: 'exceeded',
          runs: 3,
          observedMax: 256,
          above: 1,
          requested: '80B',
        },
      ],
    },
  };
  record(v, { action: 'resources', resources });
  const { html, data } = view(v);
  const charts = data.items[0].plots;
  assert.ok(validStoredPlots(charts));
  assert.deepEqual(
    charts.map((c) => c.key),
    ['elapsed', 'memory'],
  );
  assert.equal(charts[1].limit, 80);
  assert.deepEqual(charts[1].values, [[64, 256, 80]]);
  assert.match(html, /Exact readings/);
  assert.doesNotMatch(html, /PRIVATE/);
  const invalid = structuredClone(charts);
  invalid[0].values[0].push(-1);
  assert.equal(validStoredPlots(invalid), false);
  assert.equal(validStoredPlots([{ ...charts[0], name: 'PRIVATE' }]), false);
  assert.equal(validStoredPlots([{ ...charts[0], values: [Array(101).fill(1)] }]), false);
  assert.deepEqual(resourcePlots({ ...resources, runs: 4 }), []);
});

test('a malformed session is isolated, local check history is bounded and projects stay separate', () => {
  const v = create('one'),
    second = create('two');
  writeFileSync(join(v.dir(v.reserve()), 'session.json'), '{');
  for (let i = 0; i < 42; i++)
    record(v, {
      action: 'guard',
      regression: {
        baseline: 'aa'.repeat(20),
        candidate: String(i),
        slowdown: 0.1,
        comparisons: [],
        status: 'pass',
      },
    });
  const { summary, data } = view(v);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.checks, 40);
  assert.ok(!data.items.some((a) => a.title.endsWith('→ 0')));
  assert.equal(view(second).data.items.length, 0);
});

test('Studio follows the active draft and keeps reviewed inputs and raw check output private', () => {
  const v = create('reviewed');
  const id = v.reserve();
  const secret = 'PRIVATE_PLAN_INPUT';
  const reviewPlan = {
    checks: secret + '.json',
    planHash: 'b'.repeat(64),
    steps: [{ id: 'size', kind: 'size' }],
    inputs: [{ path: secret, digest: 'c'.repeat(64) }],
  };
  const draft = {
    id: 'a1',
    focus: { name: 'compute', file: 'run.js', line: 9 },
    choice: { language: 'javascript', kind: 'local', strategy: 'algorithm' },
  };
  const trial = {
    ...draft,
    id: 'a2',
    result: {
      status: 'rejected',
      reason: secret,
      testCounts: { runner: 'node:test', before: 3, after: 2 },
      suite: {
        status: 'fail',
        path: secret,
        summary: secret,
        results: [{ id: secret, status: 'fail', summary: secret }],
      },
    },
  };
  v.save({
    id,
    root: v.root,
    created: new Date().toISOString(),
    request: { argv: ['node', secret], checks: reviewPlan.checks, planHash: reviewPlan.planHash },
    search: {
      goal: 'speed',
      elapsed: 2,
      budget: 90,
      stop: 'needs-edit',
      reviewPlan,
      objectives: ['speed', 'memory'],
    },
    reviewPlan,
    currentAttempt: draft.id,
    scan: { hot: [], level: 'workload', files: 1, seconds: 0.2 },
    attempts: [draft, trial],
  });
  const { data, html } = view(v);
  const item = data.items.find((row) => row.kind === 'optimization');
  assert.equal(item.state, 'prepared');
  assert.equal(item.currentAttempt, 'a1');
  assert.match(item.decision, /No verified patch/);
  assert.equal(item.search.reviewPlan, undefined);
  assert.deepEqual(item.trials[1].passing, { before: 3, after: 2 });
  assert.deepEqual(item.trials[1].suite, { status: 'fail', passed: 0, total: 1 });
  assert.doesNotMatch(html, /PRIVATE_PLAN_INPUT/);
});
