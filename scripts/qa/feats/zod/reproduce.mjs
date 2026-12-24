// Run a built-in optimization with no selected function or submitted changes.
// Every run uses a separate state directory. No edits are applied to the clone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { dir, hash, repo, stage } from '../../corpus/checkout.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const { values } = parseArgs({
  options: {
    lab: { type: 'string' },
    'from-result': { type: 'string' },
    'from-proof': { type: 'string' },
    'from-home': { type: 'string' },
  },
});
const restore = ['from-result', 'from-home', 'from-proof'].map((k) => !!values[k]);
assert.ok(
  restore.every(Boolean) || !restore.some(Boolean),
  'Use all three saved inputs or run a fresh study.',
);
const lab = resolve(values.lab ?? join(repo, 'target/v4lab'));
const task = read(join(dir, 'revisions.json')).find((t) => t.id === 'zod');
assert.ok(existsSync(join(lab, 'r/zod/.git')), 'Prepare the pinned Zod clone first.');
assert.ok(
  existsSync(join(lab, 'upstream-tools/node_modules/vitest/vitest.mjs')),
  'Install the pinned upstream test tools first.',
);
const { root, argv, driver } = stage(lab, task);
const baseDir = join(repo, 'target/feats/zod-lab');
mkdirSync(baseDir, { recursive: true });
const area = mkdtempSync(join(baseDir, 'study-'));
const home = resolve(values['from-home'] ?? join(area, 'state'));
const save = (name, value) =>
  writeFileSync(join(area, name + '.json'), JSON.stringify(value, null, 2) + '\n');
const run = (args, cwd = repo) => {
  const reply = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, FAST_ANYTHING_HOME: home },
    timeout: 900000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (reply.status !== 0)
    throw Error(reply.error?.message || reply.stderr.slice(-800) || reply.stdout.slice(-600));
  return reply.stdout;
};
console.log('Study directory', area);
const auto = values['from-result']
  ? read(values['from-result'])
  : JSON.parse(
      run([
        'dist/cli.js',
        'optimize',
        '--cwd',
        root,
        '--no-infer',
        '--native',
        '--budget',
        '6m',
        '--limit',
        '2',
        '--runs',
        '11',
        '--json',
        '--',
        ...argv,
      ]),
    );
save('auto', auto);
assert.match(auto.session, /^[a-z0-9-]+$/);
const state = join(home, 'v4', hash(root).slice(0, 16), auto.session);
const session = read(join(state, 'session.json'));
assert.equal(session.root, root);
assert.deepEqual(session.request.argv, argv);
assert.equal(session.request.focus, undefined);
assert.equal(session.request.mode, 'native');
assert.equal(session.request.runs, 11);
assert.equal(session.request.noInfer, true);
assert.equal(session.request.limit, 2);
assert.equal(session.request.budget, 360);
assert.equal(auto.attempts.length, 1);
const attempt = auto.attempts[0];
assert.deepEqual(attempt.result, session.attempts[0].result);
assert.equal(auto.winner, attempt.id, 'No eligible automatic winner. Inspect the saved result.');
assert.equal(attempt.implementation, 'builtin');
assert.equal(attempt.choice.rewrite.id, 'membership');
assert.equal(attempt.focus.name, 'getEnumValues');
assert.match(attempt.id, /^a[1-9]\d*$/);
assert.match(attempt.patch, /^[a-f0-9]{64}$/);
assert.equal(attempt.result.observed.stdout, 'exact');
assert.equal(attempt.result.level, 'replay');
assert.equal(attempt.result.timing.recheck.agrees, true);
const roots = [join(state, 'base'), join(state, attempt.id, 'proof-' + attempt.patch.slice(0, 16))];
const file = 'packages/zod/src/v4/core/util.ts';
assert.deepEqual(attempt.paths, [file]);
assert.deepEqual(
  roots.map((r) => hash(readFileSync(join(r, file)))),
  attempt.files[file],
);
assert.equal(hash(readFileSync(join(state, attempt.id, 'change.patch'))), attempt.patch);
const stdout = roots.map((r) => {
  assert.equal(hash(readFileSync(join(r, 'fa-workload.mjs'))), driver);
  return run(argv.slice(1), r);
});
assert.equal(stdout[0], stdout[1]);
assert.equal(stdout[0], task.expected + '\n');
const proof = values['from-proof']
  ? read(values['from-proof'])
  : read(
      run([
        join(dir, 'check-upstream.mjs'),
        '--lab',
        lab,
        '--project',
        'zod',
        '--session',
        auto.session,
        '--home',
        home,
        '--attempt',
        attempt.id,
      ])
        .trim()
        .split(/\r?\n/)
        .at(-1),
    );
assert.equal(proof.driverSha256, driver);
assert.equal(proof.patchSha256, attempt.patch);
assert.equal(proof.commit, task.hash);
assert.deepEqual(proof.timing.samples, attempt.result.timing.samples);
assert.deepEqual(proof.types.original, proof.types.candidate);
assert.deepEqual(proof.upstream.original, proof.upstream.candidate);
assert.equal(proof.upstream.original.failed, 0);
const differential = JSON.parse(
  run(['--import', 'tsx', join(import.meta.dirname, 'compare.mjs'), ...roots]),
);
const data = {
  commit: task.hash,
  driverSha256: driver,
  patchSha256: attempt.patch,
  sha256: hash(stdout[0]),
  tests: proof.upstream.original,
  types: proof.types.original,
  compiler: proof.types.compiler,
  differential,
};
save('checks', data);
console.log(run(['scripts/qa/recount.mjs', join(area, 'auto.json')]).trim());
console.log(JSON.stringify(data));
