// Run only on a trusted checkout. All generated files go in a fresh lab directory.
import assert from 'node:assert/strict';
import { edit as editSparse } from './sparse.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants, cpus, setPriority } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const repo = resolve(import.meta.dirname, '../../../..');
const { values } = parseArgs({
  options: {
    source: { type: 'string', default: join(repo, 'target/feats/r/vscode') },
    runs: { type: 'string', default: '3' },
    'check-only': { type: 'boolean' },
    sparse: { type: 'boolean' },
  },
});
const runs = Number(values.runs);
assert.ok(Number.isInteger(runs) && runs >= 3 && runs <= 21, 'Choose 3 to 21 runs.');
const root = realpathSync(values.source);
const lab = join(repo, 'target/feats/code-lab');
mkdirSync(lab, { recursive: true });
const area = mkdtempSync(join(realpathSync(lab), 'study-'));
const project = join(area, 'project');
const tmp = join(area, 'tmp');
const home = join(area, 'home');
mkdirSync(tmp);
console.log(area);
setPriority(0, constants.priority.PRIORITY_LOW);
const env = {
  ...process.env,
  CI: '1',
  NO_COLOR: '1',
  TZ: 'UTC',
  GIT_TERMINAL_PROMPT: '0',
  FAST_ANYTHING_HOME: home,
  TMPDIR: tmp,
  TEMP: tmp,
  TMP: tmp,
  TSX_DISABLE_CACHE: '1',
};
for (const k of [
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_COMPILE_CACHE',
  'NODE_V8_COVERAGE',
  'NODE_TEST_CONTEXT',
  'FORCE_COLOR',
])
  delete env[k];
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const hash = (data) => createHash('sha256').update(data).digest('hex');
const digest = (file) => hash(readFileSync(file));
const save = (name, data) => writeFileSync(join(area, name), data, { flag: 'wx' });
function run(command, args, cwd, log, codes = [0]) {
  const r = spawnSync(command, args, {
    cwd,
    env,
    timeout: 600000,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  });
  if (log) {
    save(log, r.stdout ?? '');
    if (r.stderr) save(log + '.stderr.txt', r.stderr);
  }
  if (r.error) throw r.error;
  if (!codes.includes(r.status))
    throw Error((log || command) + ' exited ' + r.status + '\n' + (r.stderr || r.stdout).slice(-1800));
  return r.stdout;
}
const git = (...args) => run('git', ['--no-optional-locks', ...args], root);
const node = (args, log, cwd = project, codes) => run(process.execPath, args, cwd, log, codes).trim();
const commit = 'b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97';
const clean = () => {
  assert.equal(git('rev-parse', 'HEAD').trim(), commit);
  git('diff', '--quiet', '--no-ext-diff', 'HEAD', '--');
};
clean();
const paths = git('ls-files', '-z').split('\0');
assert.equal(paths.pop(), '');
assert.equal(paths.length, 22589);
assert.equal(new Set(paths).size, paths.length);
const common = 'src/vs/base/common/';
const file = common + 'filters.ts';
const upstream = 'src/vs/base/test/common/filters.test.ts';
const modules = paths.filter((p) => p.startsWith(common));
const sources = [...modules, 'LICENSE.txt', 'src/vs/nls.ts', upstream, 'src/vs/base/test/common/utils.ts'];
for (const name of sources) {
  const original = join(root, name);
  assert.ok(paths.includes(name) && lstatSync(original).isFile(), name);
  mkdirSync(dirname(join(project, name)), { recursive: true });
  copyFileSync(original, join(project, name));
}
const drivers = ['benchmark.mjs', 'search.mjs', 'check.mjs'];
for (const name of drivers) copyFileSync(join(import.meta.dirname, name), join(project, name));
mkdirSync(join(project, 'node_modules'));
const tsx = join(repo, 'node_modules', 'tsx');
symlinkSync(tsx, join(project, 'node_modules', 'tsx'), 'junction');
const write = (name, data) => writeFileSync(join(project, name), data + '\n', { flag: 'wx' });
write('package.json', JSON.stringify({ name: 'vscode-paths', type: 'module', private: true }));
const typed = ['quickInput', 'terminalService', 'notebookEditor', 'settings.json', 'extHost'];
const direct = [
  'filters.test.ts',
  'base/common/strings',
  'editorGroup',
  'package.json',
  'wkb',
  'diffEditor',
  'fileService',
  'coreCommands',
  'missing-module.ts',
];
const queries = [...typed.flatMap((word) => Array.from(word, (_, i) => word.slice(0, i + 1))), ...direct];
write('data.json', JSON.stringify({ paths, queries }));
const driver = ['--import', 'tsx', 'benchmark.mjs'];
const checks = ['--import', 'tsx', '--test-reporter=tap', 'check.mjs'];
write(
  'fast.toml',
  [
    '[[workload]]',
    'name = "vscode-paths"',
    'run = ' + JSON.stringify(['node', ...driver]),
    'timeout = "90s"',
    '[checks]',
    'test = ' + JSON.stringify(['node', ...checks]),
    '[proof]',
    'runs = ' + runs,
    'fuzz = 8',
    'planted_bugs = 3',
    '[capture]',
    'limit = 24',
  ].join('\n'),
);
function check(cwd, label) {
  const output = node(checks, label + '.tap', cwd);
  const stats = {};
  for (const key of ['tests', 'pass', 'fail', 'skipped']) {
    const n = output.match(new RegExp('^# ' + key + ' (\\d+)', 'm'));
    assert.ok(n, 'Missing ' + key + ' in upstream test results');
    stats[key] = Number(n[1]);
  }
  assert.ok(stats.pass > 0 && stats.fail === 0 && stats.pass + stats.skipped === stats.tests);
  return stats;
}
console.log('Recording original scores for', queries.length, 'queries over', paths.length, 'paths.');
const events = JSON.parse(node([...checks, '--record'], 'queries.json'));
const stdout = node(driver, 'original.json');
const baseline = JSON.parse(stdout);
assert.equal(baseline.calls, queries.length * paths.length);
assert.equal(
  baseline.matches,
  events.reduce((n, q) => n + q.hits, 0),
);
const originalTests = check(project, 'original');
console.log({ baseline, originalTests });
if (values['check-only']) process.exit(0);

const cli = join(repo, 'dist', 'cli.js');
const name = values.sparse ? 'fuzzyScore' : 'isPatternInWord';
const evidence = [...drivers, 'fast.toml', 'data.json', 'original.bin', file, upstream];
const hashes = Object.fromEntries(evidence.map((p) => [p, digest(join(project, p))]));
const result = {
  schema: 1,
  date: new Date().toISOString(),
  repository: 'https://github.com/microsoft/vscode',
  commit,
  version: json(join(root, 'package.json')).version,
  platform: process.platform,
  arch: process.arch,
  cpu: cpus()[0]?.model.trim(),
  node: process.version,
  loader: json(join(tsx, 'package.json')).version,
  cli: node([cli, '--version']),
  modules: modules.length,
  hashes,
  typed,
  direct,
  events,
  baseline,
  originalTests,
  runs,
};
try {
  console.log('Profiling the complete scorer.');
  const view = JSON.parse(node([cli, 'scan', '--json'], 'scan.json'));
  assert.match(view.session, /^[a-z0-9-]+$/);
  const target = view.scan.hot.find((row) => row.symbol.file === file && row.symbol.name === name);
  result.session = view.session;
  result.scan = {
    level: view.scan.level,
    stdoutChecks: view.scan.stdoutChecks,
    seconds: view.scan.seconds,
    focus: target?.symbol,
    self: target?.self,
    calls: target?.calls,
    distinct: target?.distinct,
  };
  assert.equal(view.scan.stdoutChecks.profile, true);
  let go;
  if (values.sparse) {
    assert.ok(target?.self > 0, 'Expected measured scorer');
    console.log('Preparing sparse scoring against the unchanged command.');
    const scan = JSON.parse(node([cli, 'scan', '--whole', '--focus', file, '--json'], 'whole.json'));
    assert.equal(scan.scan.level, 'workload');
    const prep = JSON.parse(
      node(
        [
          cli,
          'prepare',
          '--session',
          scan.session,
          '--focus',
          file,
          '--strategy',
          'algorithm',
          '--native',
          '--json',
        ],
        'prepare.json',
      ),
    );
    assert.equal(prep.attempt.implementation, 'custom');
    assert.ok(prep.workspace.startsWith(home));
    editSparse(prep.workspace);
    const differential = join(import.meta.dirname, 'differential.mjs');
    result.differential = JSON.parse(node([differential, project, prep.workspace], 'differential.json'));
    assert.equal(result.differential.calls, 271335);
    result.profileSession = view.session;
    result.session = scan.session;
    console.log('Checking every score, position and miss, then measuring performance.');
    go = JSON.parse(
      node(
        [
          cli,
          'verify',
          '--session',
          scan.session,
          '--attempt',
          prep.attempt.id,
          '--runs',
          String(runs),
          '--json',
        ],
        'verify.json',
        project,
        [0, 3],
      ),
    );
  } else {
    assert.ok(
      target?.self > 0 && target.rewrites?.some((rule) => rule.id === 'string-scan'),
      'No measured string scan.',
    );
    console.log('Trying the built-in rewrite on', file + '::' + name);
    go = JSON.parse(
      node(
        [
          cli,
          'go',
          '--native',
          '--session',
          view.session,
          '--focus',
          file + '::' + name,
          '--limit',
          '1',
          '--runs',
          String(runs),
          '--json',
        ],
        'go.json',
        project,
        [0, 3],
      ),
    );
  }
  const state = join(home, 'v4', hash(realpathSync(project)).slice(0, 16), result.session);
  const attempts = json(join(state, 'session.json')).attempts;
  assert.equal(attempts.length, 1);
  const [trial] = attempts;
  result.attempt = trial.id;
  result.result = trial.result;
  result.rule = values.sparse ? 'agent-sparse' : trial.choice.rewrite?.id;
  result.patchSha256 = trial.patch;
  assert.ok(trial.result, 'No verifier evidence');
  assert.equal(trial.implementation, values.sparse ? 'custom' : 'builtin');
  assert.equal(result.rule, values.sparse ? 'agent-sparse' : 'string-scan');
  assert.deepEqual(trial.paths, [file]);
  const dir = join(state, trial.id);
  assert.equal(digest(join(dir, 'change.patch')), trial.patch);
  const proof = join(dir, 'proof-' + trial.patch.slice(0, 16));
  const [before, after] = trial.files[file];
  assert.equal(before, hashes[file]);
  assert.notEqual(after, before);
  result.candidateSha256 = after;
  if (values.sparse) assert.deepEqual(result.differential.sourceSha256, [before, after]);
  for (const [name, sha] of Object.entries(hashes)) {
    assert.equal(digest(join(project, name)), sha);
    assert.equal(digest(join(proof, name)), name === file ? after : sha);
  }
  assert.equal(digest(join(root, file)), before);
  clean();
  console.log(go.summary);
  console.log('Checking every candidate result against the original.');
  const candidate = node(driver, 'candidate.json', proof);
  result.candidate = JSON.parse(candidate);
  result.candidateTests = check(proof, 'candidate');
  assert.deepEqual(result.candidateTests, originalTests);
  assert.equal(candidate, stdout);
  if (trial.result.status === 'keep') {
    assert.equal(go.winner, trial.id);
    assert.ok(trial.result.checks.includes('test'));
    assert.equal(trial.result.observed.stdout, 'exact');
    if (!values.sparse) assert.ok(trial.result.replay?.recorded > 0);
    else assert.equal(trial.result.level, 'workload');
  } else process.exitCode = 3;
  result.completed = true;
} finally {
  save('result.json', JSON.stringify(result, null, 2) + '\n');
  console.log(join(area, 'result.json'));
}
