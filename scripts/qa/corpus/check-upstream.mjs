// Compare an original library with the exact code from a timed V3 trial.
// Read the application patch from the session and use a separate disposable copy
// for each run. Never apply the patch to the clone used for scanner comparisons.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkTypes } from './check-types.mjs';
import { dir, execute, git, hash, stage } from './checkout.mjs';

const { values: flags } = parseArgs({
  options: {
    lab: { type: 'string' },
    'types-only': { type: 'boolean' },
    project: { type: 'string', default: 'zod' },
    home: { type: 'string' },
    session: { type: 'string' },
    attempt: { type: 'string', default: 'a1' },
  },
});
for (const key of ['lab', 'home', 'session']) if (!flags[key]) throw Error('Missing --' + key);
assert.match(flags.session, /^[a-z0-9-]+$/);
assert.match(flags.attempt, /^a[1-9]\d*$/);
const lab = realpathSync(resolve(flags.lab));
const tools = join(lab, 'upstream-tools');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const packages = json(join(dir, 'upstream-tools.json')).devDependencies;
if (!flags['types-only'])
  for (const [name, version] of Object.entries(packages)) {
    assert.equal(json(join(tools, 'node_modules', name, 'package.json')).version, version);
  }
assert.ok(['zod', 'vue'].includes(flags.project), 'Choose --project zod or --project vue');
const vue = flags.project === 'vue';
const scope = vue ? '__tests__/**/*.spec.ts' : 'src/v4/classic/tests/**/*.test.ts';
const task = json(join(dir, 'revisions.json')).find((t) => t.id === flags.project);
const { root, driver } = stage(lab, task);
const state = join(resolve(flags.home), 'v4', hash(root).slice(0, 16), flags.session);
const session = json(join(state, 'session.json'));
assert.equal(session.root, root);
assert.equal(hash(readFileSync(join(state, 'base', 'fa-workload.mjs'))), driver);
const a = session.attempts.find((a) => a.id === flags.attempt);
assert.ok(a.result.timing, 'Use a trial that reached the measurement stage');
const file = vue ? 'packages/shared/src/normalizeProp.ts' : 'packages/zod/src/v4/core/util.ts';
assert.deepEqual(a.paths, [file]);
const patch = join(state, a.id, 'change.patch');
assert.equal(hash(readFileSync(patch)), a.patch);
const candidate = join(state, a.id, 'proof-' + a.patch.slice(0, 16), file);
assert.deepEqual([hash(readFileSync(join(root, file))), hash(readFileSync(candidate))], a.files[file]);
assert.equal(git(root, ['rev-parse', 'HEAD']), task.hash);
const location = mkdtempSync(join(flags['types-only'] ? lab : tools, 'verification-'));
const types = checkTypes({
  area: location,
  base: join(state, 'base'),
  candidate: join(state, a.id, 'proof-' + a.patch.slice(0, 16)),
  file,
  vue,
});
console.log('TypeScript', types.compiler, types.original.files, 'matching declaration files');
if (flags['types-only']) {
  const written = join(location, 'types.json');
  writeFileSync(
    written,
    JSON.stringify({ commit: task.hash, patchSha256: a.patch, types }, null, 2) + '\n',
  );
  console.log(written);
  process.exit(0);
}
const check = (edited) => {
  const area = join(location, edited ? 'candidate' : 'original');
  const source = join(area, 'src');
  cpSync(join(root, vue ? 'packages/shared/src' : 'packages/zod/src'), source, { recursive: true });
  if (vue) {
    cpSync(join(root, 'packages/shared/__tests__'), join(area, '__tests__'), { recursive: true });
    cpSync(join(root, 'packages/reactivity/src'), join(area, 'reactivity'), { recursive: true });
  } else copyFileSync(join(root, 'scripts', 'fail-on-console.ts'), join(area, 'fail-on-console.ts'));
  if (edited) copyFileSync(candidate, join(source, vue ? 'normalizeProp.ts' : 'v4/core/util.ts'));
  const config = vue
    ? {
        define: { __DEV__: true },
        resolve: {
          alias: {
            '@vue/shared': join(source, 'index.ts').replaceAll('\\', '/'),
            '@vue/reactivity': join(area, 'reactivity', 'index.ts').replaceAll('\\', '/'),
          },
        },
        test: { include: [scope], globals: true, isolate: true, watch: false, fileParallelism: false },
      }
    : {
        resolve: {
          alias: ['zod/v4/core', 'zod/v4', 'zod'].map((find) => ({
            find,
            replacement: join(source, find.slice(3).replace(/^\//, ''), 'index.ts').replaceAll('\\', '/'),
          })),
        },
        test: {
          include: [scope],
          setupFiles: ['./fail-on-console.ts'],
          isolate: true,
          watch: false,
          fileParallelism: false,
        },
      };
  writeFileSync(join(area, 'vitest.config.mjs'), 'export default ' + JSON.stringify(config) + '\n');
  const file = join(area, 'vitest.json');
  const r = execute(
    process.execPath,
    [
      join(tools, 'node_modules', 'vitest', 'vitest.mjs'),
      'run',
      '--config',
      'vitest.config.mjs',
      '--reporter=json',
      '--outputFile=vitest.json',
    ],
    area,
    { NODE_ENV: 'test' },
    600000,
  );
  if (!existsSync(file)) throw Error((r.error || r.out).slice(-600));
  const record = json(file);
  const summary = {
    files: record.testResults.length,
    tests: record.numTotalTests,
    passed: record.numPassedTests,
    failed: record.numFailedTests,
    skipped: record.numPendingTests,
  };
  console.log(edited ? 'candidate' : 'original', summary);
  if (!r.ok || !record.success) {
    for (const result of record.testResults.filter((item) => item.status === 'failed').slice(0, 5))
      console.error(result.name, result.message.slice(0, 170));
    throw Error('Upstream suites failed. Inspect ' + file);
  }
  assert.ok(summary.files > 0 && summary.passed > 0);
  const testNames = record.testResults
    .flatMap((row) =>
      row.assertionResults.map((test) =>
        [row.name.replaceAll('\\', '/').split('/').at(-1), test.fullName, test.status].join('/'),
      ),
    )
    .sort();
  return { ...summary, testNamesSha256: hash(JSON.stringify(testNames)) };
};
const original = check(false),
  candidateTests = check(true);
assert.deepEqual(candidateTests, original);
const data = {
  schema: 1,
  project: task.repo,
  ref: task.ref,
  commit: task.hash,
  driverSha256: driver,
  mode: session.scan.quick ? 'quick' : 'full',
  stdoutChecks: session.scan.stdoutChecks,
  observed: a.result.observed,
  node: process.version,
  focus: a.focus,
  implementation: a.implementation ?? 'builtin',
  change:
    a.implementation === 'custom' ? { strategy: a.choice.strategy, kind: 'custom' } : a.choice.rewrite,
  patchSha256: a.patch,
  verifiedAt: a.verifiedAt,
  initial: (a.previous ?? []).map((old) => ({
    status: old.result.status,
    timing: old.result.timing,
    patchSha256: old.patch,
  })),
  verdict: a.result.status,
  timing: a.result.timing,
  replay: a.result.replay,
  upstream: { packages, scope, original, candidate: candidateTests },
  types,
};
if (vue) {
  data.differential = ['production', 'development'].map((mode) => {
    const checked = execute(
      process.execPath,
      [
        '--import',
        'tsx',
        join(dir, 'compare-style.mjs'),
        join(state, 'base'),
        join(state, a.id, 'proof-' + a.patch.slice(0, 16)),
        mode,
      ],
      root,
    );
    if (!checked.ok) throw Error(checked.error.slice(-300));
    return JSON.parse(checked.out);
  });
}
const output = join(location, 'proof.json');
writeFileSync(output, JSON.stringify(data, null, 2) + '\n');
console.log(output);
