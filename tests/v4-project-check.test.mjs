import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runChecks } from '../dist/checks/index.js';
import { readPlan } from '../dist/checks/plan.js';
import { Engine } from '../dist/engine.js';
import { Vault } from '../dist/workspace.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const size = { id: 'assets', kind: 'size', artifact: 'build', maxBytes: 7 };
const resources = { id: 'batch', kind: 'resources', argv: ['node', 'report.mjs'], runs: 3, maxTime: '30s' };
const guard = { id: 'baseline', kind: 'guard', argv: ['node', 'report.mjs'], base: 'HEAD~1' };
const leaks = { id: 'retained', kind: 'leaks', focus: 'app.mjs::render', inputs: 'cases.json' };
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const plan = (checks) => JSON.stringify({ schema: 1, checks });
const snapshot = (root) =>
  readdirSync(root, { recursive: true })
    .sort()
    .map((file) => {
      const path = join(root, file);
      const info = lstatSync(path, { bigint: true });
      return [file, info.mtimeNs, info.isFile() ? digest(readFileSync(path)) : null];
    });

function project(t) {
  const parent = fileURLToPath(new URL('../target/astra-autofix/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'checks-'));
  const root = join(dir, 'sample project');
  const home = join(dir, 'home');
  mkdirSync(join(root, 'build'), { recursive: true });
  const previous = process.env.FAST_ANYTHING_HOME;
  process.env.FAST_ANYTHING_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.FAST_ANYTHING_HOME;
    else process.env.FAST_ANYTHING_HOME = previous;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const vault = new Vault(root);
  const write = (file, bytes) => writeFileSync(join(root, file), bytes);
  const save = (...steps) => write('fast-checks.json', plan(steps));
  write('build/a.txt', 'abc');
  write('build/b.txt', '1234');
  function machine(expected, argv, text = false) {
    const [program, ...args] = argv;
    const run = spawnSync(program, args, {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, FAST_ANYTHING_HOME: home, TEMP: dir, TMP: dir, TMPDIR: dir },
    });
    assert.ifError(run.error);
    assert.equal(run.status, expected, run.stderr + ' ' + run.stdout.slice(0, 1500));
    return text ? run.stdout : JSON.parse(run.stdout);
  }
  const invoke = (expected, ...args) =>
    machine(expected, [process.execPath, cli, '--cwd', root, '--json', ...args]);
  return { dir, root, home, vault, write, save, machine, invoke };
}

test('CLI preview retains argv fragments and pins the exact bytes of a custom plan before any run', (t) => {
  const { dir, root, home, write, machine, invoke } = project(t);
  const marker = join(dir, 'should-not-run');
  const argv = [
    'node',
    '-e',
    "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'ran')",
    '--',
    'space in one argument',
    '',
    'a|b',
    'first\nsecond',
    'é',
    '$HOME',
  ];
  const checks = 'plans/local checks.json';
  mkdirSync(join(root, 'plans'));
  const raw = '\ufeff' + plan([size, { ...resources, argv }, leaks, guard]) + '\r\n';
  write(checks, raw);
  const before = snapshot(root);
  const review = invoke(
    0,
    'check',
    '--checks',
    '.\\plans\\local checks.json',
    '--only',
    'batch',
    '--dry-run',
    '--compact',
  );
  assert.equal(review.check.status, 'preview');
  assert.equal(review.check.runsCode, true);
  assert.equal(review.check.path, checks);
  assert.equal(review.check.planHash, digest(raw));
  assert.deepEqual(
    review.check.results.map((r) => r.id),
    ['batch'],
  );
  assert.deepEqual(review.check.results[0].config, { argv, runs: 3, maxTime: '30s' });
  const [next] = review.actions;
  assert.equal(next.effect, 'run');
  assert.deepEqual(next.args, { checks, only: 'batch', planHash: digest(raw) });
  assert.deepEqual(snapshot(root), before);
  assert.equal(existsSync(home), false);
  assert.equal(existsSync(marker), false);
  // A whitespace-only change invalidates the displayed action.
  write(checks, raw + '\n');
  const changed = machine(1, next.argv);
  assert.match(changed.error.message, /changed after review/i);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(home), false);
});

test('size-only CLI selection handles equality, overages and missing outputs without writes', (t) => {
  const { root, home, save, invoke, machine } = project(t);
  save(size, { ...size, id: 'over', maxBytes: 6 }, { ...size, id: 'absent', artifact: 'missing' });
  const before = snapshot(root);
  const preview = invoke(0, 'check', '--dry-run', '--only', 'assets');
  assert.equal(preview.check.runsCode, false);
  const pass = machine(0, preview.actions[0].argv);
  assert.equal(pass.check.status, 'pass');
  assert.deepEqual(pass.check.results[0].size, { actual: 7, limit: 7 });
  const fail = invoke(3, 'check', '--only', 'over');
  assert.equal(fail.check.status, 'fail');
  assert.equal(fail.check.exitCode, 3);
  assert.deepEqual(fail.check.results[0].size, { actual: 7, limit: 6 });
  assert.match(fail.check.results[0].summary, /1 byte over$/);
  const report = invoke(1, 'check');
  assert.equal(report.check.status, 'error');
  assert.equal(report.check.exitCode, 1);
  assert.deepEqual(
    report.check.results.map((r) => r.status),
    ['pass', 'fail', 'error'],
  );
  assert.deepEqual(
    report.actions.map((a) => [a.effect, a.args.only, a.args.dryRun, a.args.planHash]),
    ['over', 'absent'].map((id) => ['read', id, true, report.check.planHash]),
  );
  assert.deepEqual(snapshot(root), before);
  assert.equal(existsSync(home), false);
});

test('a pinned continuation round trips plan names starting with an option character', (t) => {
  const { write, invoke, machine } = project(t);
  write('-qa.json', plan([size]));
  const review = invoke(0, 'check', '--checks', './-qa.json', '--dry-run');
  const report = machine(0, review.actions[0].argv);
  assert.equal(report.check.status, 'pass');
  assert.equal(report.check.planHash, review.check.planHash);
});

test('terminal previews show entire command fragments with escaped control characters', (t) => {
  const { root, save, machine, home } = project(t);
  const long = 'a'.repeat(260) + 'END';
  save({
    ...guard,
    argv: ['node', 'report.mjs', long, 'a\x1b[31mred\nnext', '\u202eabc'],
    build: ['node', 'build with spaces.mjs'],
    test: ['node', 'test.mjs'],
    goal: 'memory',
    growth: 0.04,
    slowdown: 0.03,
  });
  const text = machine(0, [process.execPath, cli, '--cwd', root, 'check', '--dry-run'], true);
  assert.ok(text.includes(long));
  assert.ok(text.includes('a\\u001b[31mred\\nnext'));
  assert.ok(text.includes('\\u202eabc'));
  assert.doesNotMatch(text, /[\x1b\u202e]/);
  assert.match(text, /build with spaces\.mjs/);
  assert.match(text, /test\.mjs/);
  assert.match(text, /3%/);
  assert.match(text, /4%/);
  assert.equal(existsSync(home), false);
});

test('one project can reject a retained object leak while accepting a smaller, faster Git revision', (t) => {
  const { root, write, save, invoke } = project(t);
  const off = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const git = (...args) => {
    const r = spawnSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=' + off,
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      {
        cwd: root,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: off },
      },
    );
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '--template=', '-b', 'main');
  write('app.mjs', readFileSync(new URL('../examples/v4-leaks/app.mjs', import.meta.url)));
  write('fast-leaks.json', readFileSync(new URL('../examples/v4-leaks/fast-leaks.json', import.meta.url)));
  save(
    { kind: 'leaks', id: 'history' },
    { ...guard, head: 'HEAD', runs: 3, goal: 'memory', growth: 0.3, slowdown: 0.3 },
    size,
  );
  write(
    'report.mjs',
    'const value = Buffer.alloc(48 * 1024 * 1024, 7); setTimeout(() => console.log(value.at(-1)), 350);',
  );
  git('add', '.');
  git('commit', '-qm', 'Baseline');
  write('report.mjs', 'console.log(Buffer.alloc(1024, 7).at(-1));');
  git('commit', '-qam', 'Avoid the large buffer and redundant delay');
  const head = git('rev-parse', 'HEAD');
  const result = invoke(3, 'check').check;
  assert.equal(result.status, 'fail');
  assert.deepEqual(
    result.results.map((r) => r.status),
    ['fail', 'pass', 'pass'],
    JSON.stringify(result.results),
  );
  assert.equal(result.results[0].leaks.status, 'growth');
  assert.equal(result.results[1].guard.goal, 'memory');
  assert.equal(result.results[1].guard.candidate, head);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
});

test('a real runtime row runs in a private copy and allows the next check to finish', (t) => {
  const { root, vault, save, write, invoke } = project(t);
  write(
    'report.mjs',
    "import {writeFileSync} from 'node:fs'; writeFileSync('generated.txt', 'local'); console.log(7);",
  );
  write('fast.toml', '[[workload]]\nname="report"\nrun=["node","report.mjs"]\noutputs=["generated.txt"]\n');
  save({ ...resources, argv: undefined, workload: 'report' }, size);
  const before = snapshot(root);
  const report = invoke(0, 'check');
  assert.equal(report.check.status, 'pass');
  assert.deepEqual(
    report.check.results.map((r) => r.id),
    ['batch', 'assets'],
  );
  assert.equal(report.check.results[0].limits.checks[0].runs, 3);
  assert.deepEqual(snapshot(root), before);
  assert.equal(vault.hasWriter(), false);
});

test('invalid plans and incompatible flags fail before any runner or lock', async (t) => {
  const { root, home, vault, save, write, invoke } = project(t);
  assert.throws(() => readPlan(root, {}), /not found/i);
  const maximum = Array.from({ length: 64 }, (_, i) => ({ ...size, id: 'row' + i }));
  write('fast-checks.json', plan(maximum).padEnd(1048576));
  assert.equal(readPlan(root, {}).selected.length, 64);
  for (const raw of [
    '',
    '{',
    '[]',
    'null',
    plan([]),
    JSON.stringify({ schema: 2, checks: [size] }),
    JSON.stringify({ schema: 1, checks: [size], unexpected: true }),
    plan([...maximum, size]),
    Buffer.concat([
      Buffer.from('{"schema":1,"checks":[{"id":"a","kind":"size","maxBytes":1,"artifact":"'),
      Buffer.from([255]),
      Buffer.from('"}]}'),
    ]),
    plan([size]).padEnd(1048577),
  ]) {
    write('fast-checks.json', raw);
    assert.throws(() => readPlan(root, {}));
  }
  let calls = 0;
  for (const bad of [
    { ...size },
    { ...size, id: ' bad' },
    { ...size, id: 'negative', maxBytes: -1 },
    { ...size, id: 'unexpected', argv: ['node'] },
    { ...size, id: 'fraction', maxBytes: 1.5 },
    { id: 'other', kind: 'apply' },
    { ...resources, argv: [] },
    { ...resources, argv: ['node', 'a\0b'] },
    { ...resources, argv: ['node', null] },
    { ...resources, argv: undefined },
    { ...resources, runs: 2 },
    { ...resources, script: 'bench' },
    { ...resources, workload: 'nightly' },
    { ...resources, workspace: 'pkg' },
    { ...resources, maxTime: undefined },
    { ...resources, maxTime: '1MiB' },
    { ...resources, maxTime: '0' },
    { ...guard, build: 'node build' },
    { ...guard, test: [] },
    { ...guard, goal: 'balanced' },
    { ...guard, growth: 0.1 },
    { ...guard, base: '--help' },
    { ...guard, head: '..' },
    { ...guard, test: ['  '] },
    { ...resources, argv: [' '] },
    { ...resources, argv: undefined, script: '   ' },
    { ...resources, argv: undefined, script: 'bench', workspace: '../outside' },
    { ...leaks, focus: 'app.cc::test' },
    { ...leaks, focus: 'app.mjs::bad()' },
    { ...leaks, inputs: undefined },
    { ...leaks, focus: undefined },
    { ...leaks, focus: 'app.mjs::test::extra' },
    { ...leaks, focus: 'app.mjs::' },
    { ...leaks, resident: true },
    { ...leaks, scenario: 'server.json' },
  ]) {
    save(size, bad);
    await assert.rejects(
      runChecks(vault, { only: 'assets' }, undefined, async () => {
        calls++;
      }),
      undefined,
      JSON.stringify(bad),
    );
  }
  assert.equal(calls, 0);
  save(resources);
  for (const input of [
    { only: 'missing' },
    { planHash: 'wrong' },
    { dryRun: 'true' },
    { argv: ['node'] },
    { runs: 3 },
    { goal: 'speed' },
  ])
    assert.throws(() => readPlan(root, input));
  assert.match(
    invoke(1, 'check', '--dry-run', '--', 'node', 'report.mjs').error.message,
    /argv|unrecognized/i,
  );
  assert.match(invoke(1, 'size', '--artifact', 'build', '--only', 'batch').error.message, /with check/i);
  assert.equal(existsSync(home), false);
});

test('plan files and referenced inputs stay under the project and reject linked ancestors', (t) => {
  const { root, dir, home, save } = project(t);
  save(size);
  const outside = join(dir, 'external');
  mkdirSync(outside);
  writeFileSync(join(outside, 'plan.json'), plan([size]));
  symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const checks of [
    'missing.json',
    '../external/plan.json',
    '..\\external\\plan.json',
    join(outside, 'plan.json'),
    'linked/plan.json',
    'build',
    '.git/config',
    'a:stream',
  ])
    assert.throws(() => readPlan(root, { checks }), undefined, checks);
  for (const path of ['../external/plan.json', 'linked/plan.json', '.git/HEAD', 'a:stream']) {
    for (const step of [
      { ...size, artifact: path },
      { ...leaks, inputs: path },
      { ...leaks, focus: path + '::run' },
      { kind: 'leaks', id: 'probe', scenario: path },
      { ...resources, argv: undefined, scenario: path },
    ]) {
      save(step);
      assert.throws(() => readPlan(root, { dryRun: true }), undefined, JSON.stringify(step));
    }
  }
  assert.equal(existsSync(home), false);
});

test('valid variants preserve explicit sources, allowed limits and check order', async (t) => {
  const { vault, save, home } = project(t);
  const rows = [
    { ...resources, argv: undefined, script: 'bench:ci', workspace: '@example/report', noInfer: true },
    { ...guard, argv: undefined, scenario: 'server.json', head: 'main~2', goal: 'memory', growth: 0.03 },
    { kind: 'leaks', id: 'service', scenario: 'fast-service.json', resident: true },
    { kind: 'leaks', id: 'default' },
    { ...leaks, focus: 'app.py::render' },
    { ...size, maxBytes: 0 },
  ];
  save(...rows);
  const { check } = await runChecks(vault, { dryRun: true }, undefined, () =>
    assert.fail('preview must not run code'),
  );
  assert.equal(check.status, 'preview');
  assert.deepEqual(
    check.results.map(({ id, kind, config }) => ({ id, kind, ...config })),
    JSON.parse(plan(rows)).checks,
  );
  assert.equal(existsSync(home), false);
});

function resourceView(overrides = {}) {
  return {
    action: 'resources',
    resources: {
      outputChecked: true,
      runs: 3,
      seconds: 0.1,
      samples: [0.1, 0.1, 0.2],
      scope: { cpu: 'process', memory: 'process', gpu: 'direct' },
      metrics: {},
      ...overrides,
    },
  };
}
const sizeView = (bytes = 7) => ({ action: 'size', size: { artifact: 'build', goal: 'audit', bytes } });

test('one writer lock covers all rows and the plan is read only once', async (t) => {
  const { vault, save } = project(t);
  save(resources, size, { ...resources, id: 'final' });
  const reviewed = readPlan(vault.root, { dryRun: true });
  const calls = [];
  let active = 0,
    acquisitions = 0;
  const observed = {
    root: vault.root,
    locked: async (run) => {
      acquisitions++;
      return vault.locked(run);
    },
  };
  const report = await runChecks(
    observed,
    { planHash: reviewed.planHash },
    undefined,
    async (kind, args, label) => {
      assert.equal(vault.hasWriter(), true);
      assert.equal(active++, 0);
      calls.push({ kind, args, label });
      if (calls.length === 1) save({ ...resources, id: 'changed', argv: ['unreviewed'] });
      await Promise.resolve();
      active--;
      return kind === 'size' ? sizeView() : resourceView();
    },
  );
  assert.equal(report.check.status, 'pass');
  assert.equal(acquisitions, 1);
  assert.equal(active, 0);
  assert.equal(vault.hasWriter(), false);
  assert.equal(existsSync(join(vault.home, 'session.lock')), false);
  assert.deepEqual(
    calls.map((r) => r.kind),
    ['resources', 'size', 'resources'],
  );
  assert.deepEqual(calls[2].args, { argv: resources.argv, runs: 3, maxTime: '30s' });
  assert.match(calls[2].label, /final/);
  assert.equal(report.check.planHash, reviewed.planHash);
  assert.throws(() => readPlan(vault.root, { planHash: reviewed.planHash }), /changed/i);
});

test('a concurrent writer blocks runtime checks while preview and selected size audits stay readable', async (t) => {
  const { vault, save } = project(t);
  save(resources, size);
  const engine = new Engine(vault.root);
  await vault.locked(async () => {
    await assert.rejects(engine.execute('check', { only: 'batch' }), /another comparison/i);
    const preview = await engine.execute('check', { dryRun: true });
    assert.equal(preview.check.status, 'preview');
    assert.equal(preview.check.results.length, 2);
    const sizes = await engine.execute('check', { only: 'assets', planHash: preview.check.planHash });
    assert.equal(sizes.check.status, 'pass');
    assert.equal(sizes.check.runsCode, false);
    assert.equal(vault.hasWriter(), true);
  });
  assert.equal(vault.hasWriter(), false);
});

test('cancellation stops the entire plan, preserving the original abort reason and releasing the lock', async (t) => {
  const { root, home, vault, save } = project(t);
  save(resources, size);
  const before = snapshot(root);
  const reason = new Error('test cancellation');
  const aborted = AbortSignal.abort(reason);
  await assert.rejects(new Engine(root, undefined, aborted).execute('check'), (error) => error === reason);
  assert.equal(existsSync(home), false);
  for (const rejected of [false, true]) {
    const controller = new AbortController();
    const seen = [];
    await assert.rejects(
      runChecks(vault, {}, controller.signal, async (kind) => {
        seen.push(kind);
        assert.equal(vault.hasWriter(), true);
        controller.abort(reason);
        if (rejected) throw new Error('interrupted child');
        return resourceView();
      }),
      (error) => error === reason,
    );
    assert.deepEqual(seen, ['resources']);
    assert.equal(vault.hasWriter(), false);
    assert.equal(existsSync(join(vault.home, 'session.lock')), false);
  }
  assert.deepEqual(snapshot(root), before);
  await vault.locked(async () => assert.equal(vault.hasWriter(), true));
});

test('per-run evidence overrides cached verdicts, including equality, outliers, sparse samples and partial GPU data', async (t) => {
  const { vault, save } = project(t);
  save({ ...resources, maxTime: '200ms', maxMemory: '100B', maxGpu: '5ms' });
  const memory = { unit: 'bytes', median: 100, samples: [100, 100, 100] };
  const gpu = { unit: 'milliseconds', median: 5, samples: [5, 5, 5] };
  const evaluate = async (data) =>
    (await runChecks(vault, {}, undefined, async () => resourceView(data))).check;
  const equal = await evaluate({ metrics: { memory, gpu }, limits: { status: 'exceeded' } });
  assert.equal(equal.status, 'pass');
  assert.deepEqual(
    equal.results[0].limits.checks.map((c) => c.above),
    [0, 0, 0],
  );
  const outlier = await evaluate({
    metrics: { memory: { ...memory, samples: [100, 100, 101] } },
    limits: { status: 'pass' },
  });
  assert.equal(outlier.status, 'fail');
  assert.equal(outlier.exitCode, 3);
  assert.deepEqual(
    outlier.results[0].limits.checks.map((c) => c.above),
    [0, 1, null],
  );
  for (const data of [
    { outputChecked: false, metrics: { memory, gpu } },
    { samples: [0.1, 0.2], metrics: { memory, gpu } },
    {
      metrics: { memory, gpu: null },
      directGpu: { scope: 'direct-process-only', gpu, processCounts: [2, 2, 2] },
    },
    { metrics: { memory, gpu: { ...gpu, unit: 'seconds' } } },
    ...[
      [100, 100],
      [100, , 100],
      [0, null, 0],
      [0, NaN, 0],
      [0, Infinity, 0],
      [0, -1, 0],
      [0, 1.5, 0],
    ].map((samples) => ({ metrics: { memory: { ...memory, samples }, gpu } })),
  ]) {
    const report = await evaluate({ ...data, limits: { status: 'pass' } });
    assert.equal(report.status, 'inconclusive', JSON.stringify(data));
    assert.equal(report.exitCode, 3);
  }
});

test('missing and truncated results cannot produce a pass or invalidate later rows', async (t) => {
  const { vault, save } = project(t);
  const truncated = leakView('stable');
  truncated.leaks.passes[1].checkpoints.pop();
  const contradictory = leakView('growth');
  contradictory.leaks.status = 'stable';
  const sparse = guardView('pass');
  delete sparse.regression.comparisons[0].samples.control[1];
  const wrongRevision = guardView('pass');
  wrongRevision.regression.comparisons[0].candidate = 'b'.repeat(40);
  for (const [item, fragment] of [
    [resources, {}],
    [resources, resourceView({ outputChecked: 'false' })],
    [resources, resourceView({ metrics: undefined })],
    [{ ...resources, runs: 7 }, resourceView()],
    [{ ...resources, runs: undefined }, resourceView({ runs: 1, samples: [0.1] })],
    [size, { size: { goal: 'audit', bytes: -1 } }],
    [size, { size: { goal: 'audit', bytes: NaN } }],
    [size, { size: { goal: 'size', bytes: 1 } }],
    [leaks, { leaks: { status: 'stable', reason: 'partial' } }],
    [leaks, { leaks: { status: 'stable' } }],
    [leaks, truncated],
    [leaks, contradictory],
    [guard, { regression: { status: 'pass', summary: 'partial' } }],
    [guard, { regression: { status: 'pass' } }],
    [guard, sparse],
    [guard, wrongRevision],
    [{ ...guard, goal: 'memory' }, guardView('pass')],
  ]) {
    save(item, { ...size, id: 'last' });
    let called = 0;
    const report = await runChecks(vault, {}, undefined, async () =>
      called++ === 0 ? fragment : sizeView(),
    );
    assert.deepEqual(
      report.check.results.map((r) => r.status),
      ['inconclusive', 'pass'],
      JSON.stringify(fragment),
    );
    assert.equal(report.check.status, 'inconclusive');
    assert.equal(report.check.exitCode, 3);
    assert.equal(vault.hasWriter(), false);
  }
});

function leakView(status) {
  const pass = (growth) => {
    const growthBytes = growth ? 200000 : 0;
    return {
      status: growth ? 'growth' : 'stable',
      growthBytes,
      bytesPerCall: growthBytes / 100,
      trendBytes: growthBytes,
      noiseBytes: 0,
      sites: [],
      reason: 'complete',
      checkpoints: Array.from({ length: 11 }, (_, i) => ({
        bytes: 1_000_000 + (i * growthBytes) / 10,
        rss: null,
      })),
    };
  };
  const passes = [pass(status !== 'stable'), pass(status === 'growth')];
  const growthBytes = (passes[0].growthBytes + passes[1].growthBytes) / 2;
  return {
    action: 'leaks',
    leaks: {
      mode: 'function',
      runtime: 'node',
      status,
      callsPerBatch: 10,
      growthBytes,
      bytesPerCall: growthBytes / 100,
      thresholdBytes: 131072,
      reason: 'Memory ' + status,
      passes,
      sites: [],
    },
  };
}
function guardView(status) {
  const candidate = 'WORKTREE';
  const after = status === 'regression' ? 2 : 1;
  return {
    action: 'guard',
    regression: {
      status,
      summary: 'Comparison ' + status,
      workload: 'test',
      dependencies: 'current',
      baseline: 'a'.repeat(40),
      candidate,
      slowdown: 0.05,
      comparisons: [
        {
          candidate,
          status,
          reason: 'checked',
          ...(status === 'mismatch'
            ? {}
            : {
                before: 1,
                after,
                change: after - 1,
                low: after - 1,
                high: after - 1,
                noise: 0.01,
                samples: { base: [1, 1, 1], control: [1, 1, 1], trial: [after, after, after] },
              }),
        },
      ],
    },
  };
}
test('a resource guard requires usable timing samples and the complete selected metric', async (t) => {
  const { vault, save } = project(t);
  const view = guardView('pass');
  const comparison = view.regression.comparisons[0];
  const verify = async () => (await runChecks(vault, {}, undefined, async () => view)).check.status;
  save({ ...guard, runs: 3, goal: 'memory', growth: 0.05 });
  Object.assign(view.regression, { goal: 'memory', growth: 0.05 });
  comparison.elapsedStatus = 'pass';
  comparison.resource = {
    goal: 'memory',
    unit: 'bytes',
    status: 'pass',
    reason: 'Memory within limits',
    before: 1024,
    after: 1024,
    change: 0,
    low: -0.01,
    high: 0.01,
    noise: 0.01,
    runs: 3,
  };
  assert.equal(await verify(), 'pass');
  comparison.resource = { goal: 'memory', status: 'pass' };
  assert.equal(await verify(), 'inconclusive');
  save({ ...guard, runs: 3 });
  const timeOnly = guardView('pass');
  timeOnly.regression.comparisons[0].samples.trial = [0, 0, 0];
  const { check } = await runChecks(vault, {}, undefined, async () => timeOnly);
  assert.equal(check.status, 'inconclusive');
});

test('leak and guard decisions combine without retaining raw measurements', async (t) => {
  const { vault, save } = project(t);
  save(leaks, guard);
  for (const [memory, git, status] of [
    ['stable', 'pass', 'pass'],
    ['growth', 'pass', 'fail'],
    ['stable', 'mismatch', 'fail'],
    ['inconclusive', 'regression', 'fail'],
    ['stable', 'inconclusive', 'inconclusive'],
  ]) {
    const { check } = await runChecks(vault, {}, undefined, async (kind) =>
      kind === 'guard' ? guardView(git) : leakView(memory),
    );
    assert.equal(check.status, status);
    assert.equal(check.exitCode, status === 'pass' ? 0 : 3);
    assert.equal(check.results[0].leaks.status, memory);
    assert.equal(check.results[1].guard.status, git);
    assert.doesNotMatch(JSON.stringify(check), /checkpoints|samples|comparisons/);
  }
});

test('errors take precedence over failed or unavailable checks and never leave the project locked', async (t) => {
  const { vault, save } = project(t);
  save(leaks, guard, size, resources);
  const { check } = await runChecks(vault, {}, undefined, async (kind) => {
    if (kind === 'leaks') throw new Error('Cannot find module ' + 'x'.repeat(700));
    if (kind === 'guard') return guardView('mismatch');
    if (kind === 'size') return sizeView();
    return {};
  });
  assert.equal(check.status, 'error');
  assert.equal(check.exitCode, 1);
  assert.deepEqual(
    check.results.map((r) => r.status),
    ['error', 'fail', 'pass', 'inconclusive'],
  );
  assert.equal(check.results[0].error.code, 'dependency_missing');
  assert.ok(check.results[0].summary.length <= 480);
  assert.equal(vault.hasWriter(), false);
});
