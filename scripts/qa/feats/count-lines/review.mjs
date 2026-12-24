// Reproduce a simulated regression with the pinned VS Code helper and data.
// The four commits are local. Never stage anything in the source checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { prepare } from './reproduce.mjs';
import { hash } from '../../../../dist/system.js';
import { transform } from '../../../../dist/ts/rewrites.js';
import { renderReview } from '../../../../dist/pr/report.js';

const root = resolve(import.meta.dirname, '../../../..');
const { values } = parseArgs({
  options: { source: { type: 'string', default: join(root, 'target/feats/r/vscode') } },
});
const prior = JSON.parse(readFileSync(join(import.meta.dirname, 'automatic.json'), 'utf8'));
const scratch = join(root, 'target', 'pr-review');
mkdirSync(scratch, { recursive: true });
const area = mkdtempSync(join(scratch, 'count-lines-'));
const cwd = join(area, 'isolated');
mkdirSync(cwd);
console.log('Local evidence folder', area);
const env = {
  ...process.env,
  FAST_ANYTHING_HOME: join(area, 'sessions'),
  NODE_COMPILE_CACHE: join(area, 'cache'),
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};
for (const key of [
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_V8_COVERAGE',
  'NODE_TEST_CONTEXT',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
])
  delete env[key];
prepare(realpathSync(values.source), cwd, env);
const original = readFileSync(join(cwd, 'counter.ts'), 'utf8');
const baseline = transform(original, { file: 'counter.ts', name: 'countLines', line: 1 });
assert.equal(baseline?.rule.id, 'split-count');
assert.equal(hash(baseline.source), prior.candidateSha256);
const policy = {
  schema: 1,
  runs: 11,
  timeout: 30,
  suggest: ['counter.ts'],
  protect: ['cl100k_base.tiktoken', 'o200k_base.tiktoken'],
  workloads: [
    { id: 'vscode-vocabulary', workload: 'vocab-lines', maxIncreasePercent: { time: 25, memory: 10 } },
  ],
};
mkdirSync(join(cwd, '.github'));
writeFileSync(join(cwd, '.github/fast-anything.json'), JSON.stringify(policy, null, 2));
const git = (...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Review',
      '-c',
      'user.email=local@review.invalid',
      '-c',
      'core.hooksPath=' + env.GIT_CONFIG_GLOBAL,
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', env },
  ).trim();
const commit = (name, value, subject) => {
  writeFileSync(join(cwd, name), value);
  git('add', '-A');
  git('commit', '-qm', subject);
  return git('rev-parse', 'HEAD');
};
git('init', '-q', '--template=', '-b', 'main');
const left = commit(
  'counter.ts',
  baseline.source,
  'Baseline with the previously verified single-pass helper',
);
git('switch', '--quiet', '-c', 'topic');
const good = commit('README.md', 'Isolated countLines command.\n', 'Document the task');
const bad = commit('counter.ts', original, 'Return to the original VS Code helper');
const head = commit('README.md', 'Count the lines in two vocabulary files.\n', 'Describe inputs');
writeFileSync(join(area, 'ids.json'), JSON.stringify({ left, good, bad, head }));
const patch = join(area, 'review.patch');
const run = spawnSync(
  process.execPath,
  [join(root, 'dist', 'cli.js'), 'pr', '--base', 'main', '--head', 'topic', '--patch', patch, '--json'],
  { encoding: 'utf8', cwd, env, timeout: 540000 },
);
assert.ifError(run.error);
writeFileSync(join(area, 'out.json'), run.stdout);
const report = JSON.parse(run.stdout);
assert.equal(run.status, 3, run.stderr);
console.log(renderReview(report, false, true));
assert.equal(report.status, 'regression');
assert.equal(report.diagnosis?.boundary?.to, bad);
assert.equal(report.diagnosis.boundary.from, good);
assert.equal(report.diagnosis.boundary.adjacent, true);
assert.equal(report.diagnosis.hotspot?.name, 'countLines');
assert.equal(report.suggestion?.status, 'verified');
assert.equal(report.suggestion.rule, 'split-count');
assert.equal(report.suggestion.sha256, hash(readFileSync(patch)));
assert.equal(report.suggestion.sha256, prior.patchSha256);
git('apply', '--check', patch);
assert.equal(git('status', '--porcelain'), '');
assert.equal(hash(readFileSync(join(cwd, 'counter.ts'))), prior.files['counter.ts']);
console.log('Found the second commit, matched the reference patch and left the checkout clean.');
