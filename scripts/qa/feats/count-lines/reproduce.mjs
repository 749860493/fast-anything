// Isolate a real VS Code helper and two Git blobs. Never edit the checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { version } from '../../../../dist/meta.js';
import { bin } from '../../../../dist/system.js';
import { code, parseUnit } from '../../../../dist/ts/syntax.js';

const repo = resolve(import.meta.dirname, '../../../..');
const commit = 'b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97';
const sourceVersion = '1.151.0';
const source =
  'src/vs/workbench/contrib/terminalContrib/chatAgentTools/browser/tools/consoleCompactor/consoleCompactor.ts';
const inputDir = 'extensions/copilot/src/platform/tokenizer/node';
const inputs = [
  {
    name: 'cl100k_base.tiktoken',
    bytes: 1681126,
    lines: 100256,
    sha256: '223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7',
  },
  {
    name: 'o200k_base.tiktoken',
    bytes: 3613922,
    lines: 199998,
    sha256: '446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d',
  },
];
const names = inputs.map((row) => row.name);
const helperHash = '76ff3df81219187010a5d24035e32b50ea10b43e047278d5c8e49fd3a335745f';
const joinedHash = '8d325a0e653d8b67fcdc1e2e96adeb976c6fc6568cb4646a76434db6bde9c806';
const sha = (data) => createHash('sha256').update(data).digest('hex');
const digest = (path) => sha(readFileSync(path));
const args = [
  'go',
  '--native',
  '--goal',
  'memory',
  '--focus',
  'counter.ts::countLines',
  '--limit',
  '1',
  '--runs',
  '11',
  '--json',
];
const imports = "import {countLines} from './counter.ts';\nimport {readFileSync} from 'node:fs';\n";
const driver =
  imports +
  [
    'const counts = {};',
    'for (const name of ' + JSON.stringify(names) + ') {',
    "  counts[name] = countLines(readFileSync(name,'utf8'));",
    '}',
    'console.log(JSON.stringify(counts));',
    '',
  ].join('\n');
const tests =
  imports +
  [
    "import assert from 'node:assert/strict';",
    "for (const [text, expected] of [['',0],['abc',1],['abc\\n',1],['\\n',1],['\\n\\n',2],['\\r\\n',1],['é\\n中',2],['\\r',1],['one\\r\\ntwo\\r\\n',2]]) assert.equal(countLines(text),expected);",
    'for (const name of ' + JSON.stringify(names) + ') {',
    ' const data = readFileSync(name);',
    ' const expected = data.reduce((n,byte)=>n+Number(byte===10),0)+Number(data.at(-1)!==10);',
    " assert.equal(countLines(data.toString('utf8')),expected);",
    '}',
    '',
  ].join('\n');
const config =
  '[[workload]]\nname="vocab-lines"\nrun=["node","counts.ts"]\n[checks]\ntest=["node","test.ts"]\n';
const manifest = '{"name":"vocab-lines","private":true,"type":"module"}\n';
const output = JSON.stringify(Object.fromEntries(inputs.map((x) => [x.name, x.lines]))) + '\n';

export function prepare(root, project, env) {
  const git = (...args) =>
    execFileSync('git', ['--no-replace-objects', ...args], {
      cwd: root,
      env,
      windowsHide: true,
      maxBuffer: 8 << 20,
    });
  assert.equal(git('rev-parse', 'HEAD').toString().trim(), commit, 'Use the pinned VS Code checkout');
  const blob = (path) => git('cat-file', 'blob', commit + ':' + path);
  assert.equal(JSON.parse(blob('package.json')).version, sourceVersion);
  const file = blob(source);
  assert.equal(sha(file), '3813f6a7fc150f90b023b988616a762ee6e3fe7885ff888dce9ea2eaf60015e1');
  // Match the source checkout's CRLF and the export wrapper's trailing LF on every OS.
  const unit = parseUnit(source, file.toString('utf8').replaceAll('\n', '\r\n'));
  const fn = unit.functions.find((f) => f.name === 'countLines');
  assert.equal(fn?.line, 121);
  const helper = 'export ' + code(unit, fn.path.node) + '\n';
  assert.equal(sha(helper), helperHash);
  const write = (name, bytes) => writeFileSync(join(project, name), bytes, { flag: 'wx' });
  write('counter.ts', helper);
  write('counts.ts', driver);
  write('test.ts', tests);
  write('fast.toml', config);
  write('package.json', manifest);
  for (const row of inputs) write(row.name, blob(inputDir + '/' + row.name));
  checkProject(project);
  const run = (name) =>
    execFileSync(process.execPath, [name], { cwd: project, env, windowsHide: true, encoding: 'utf8' });
  run('test.ts');
  assert.equal(run('counts.ts'), output);
}

function checkProject(project) {
  const files = {
    'counter.ts': helperHash,
    'counts.ts': sha(driver),
    'test.ts': sha(tests),
    'fast.toml': sha(config),
    'package.json': sha(manifest),
  };
  for (const [name, hash] of Object.entries(files)) assert.equal(digest(join(project, name)), hash, name);
  const joined = createHash('sha256');
  for (const row of inputs) {
    const data = readFileSync(join(project, row.name));
    assert.equal(data.length, row.bytes);
    assert.equal(sha(data), row.sha256, row.name);
    joined.update(data);
  }
  assert.equal(joined.digest('hex'), joinedHash);
  return files;
}

function measurement(row, unit) {
  const {
    before,
    after,
    low,
    high,
    noise,
    samples: { base, control, trial },
  } = row;
  for (const series of [base, control, trial]) {
    assert.equal(series.length, 11);
    assert.ok(
      series.every((n) => n > 0 && Number.isFinite(n) && (unit !== 'bytes' || Number.isSafeInteger(n))),
    );
  }
  const median = (values) => values.toSorted((a, b) => a - b)[5];
  assert.equal(before, median(base));
  assert.equal(after, median(trial));
  return { unit, before, after, low, high, noise, samples: { base, control, trial } };
}

// Keep only portable measurements. No paths from the host, session IDs,
// command output, source text, patches or free-form diagnostic messages.
export function evidence(project, view, workerSha256, invocation = args) {
  const files = checkProject(project);
  assert.equal(view.action, 'go');
  assert.equal(view.attempts.length, 1);
  const [a] = view.attempts;
  assert.equal(a.implementation, 'builtin');
  assert.equal(a.choice.rewrite?.id, 'split-count');
  assert.deepEqual(a.paths, ['counter.ts']);
  const { status, replay, observed, timing: t } = a.result;
  assert.ok(['keep', 'rejected', 'inconclusive'].includes(status));
  assert.match(workerSha256, /^[a-f0-9]{64}$/);
  assert.match(a.patch, /^[a-f0-9]{64}$/);
  const candidate = a.files?.['counter.ts']?.[1];
  if (candidate !== undefined) assert.match(candidate, /^[a-f0-9]{64}$/);
  if (status === 'keep') {
    assert.equal(view.winner, a.id);
    assert.equal(view.outcome, 'verified');
    assert.equal(a.files['counter.ts'][0], helperHash);
    assert.ok(candidate && candidate !== helperHash);
    assert.equal(a.result.level, 'replay');
    assert.equal(observed.stdout, 'exact');
    assert.ok(a.result.checks.includes('test'));
    assert.ok(replay.recorded > 0 && replay.generated > 0 && replay.caught > 0);
    assert.equal(replay.caught, replay.mutants);
    assert.equal(replay.skipped, 0);
    assert.equal(t.resources.memory.unit, 'bytes');
    assert.ok(t.resources.memory.after < t.resources.memory.before);
  }
  if (t) {
    assert.equal(t.goal, 'memory');
    assert.equal(t.maxSlowdown, 0.05);
    assert.equal(t.minGain, 0.03);
  }
  return {
    schema: 1,
    repository: 'https://github.com/microsoft/vscode',
    commit,
    sourceVersion,
    source,
    line: 121,
    inputDir,
    inputs,
    totalBytes: inputs.reduce((n, x) => n + x.bytes, 0),
    concatenatedSha256: joinedHash,
    files,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cli: version,
    workerSha256,
    splitRuleSha256: digest(join(repo, 'dist/ts/split-results.js')),
    args: invocation,
    command: 'node counts.ts',
    runs: 11,
    verifiedAt: a.verifiedAt,
    edit: a.implementation,
    rule: a.choice.rewrite.id,
    patchSha256: a.patch,
    candidateSha256: candidate,
    outcome: view.outcome,
    status,
    goal: 'memory',
    minGain: t?.minGain,
    maxSlowdown: t?.maxSlowdown,
    reason: a.result.reason === 'lower peak memory within the slowdown limit' ? a.result.reason : undefined,
    checks: {
      projectTest: a.result.checks?.includes('test') ?? false,
      boundaryCases: 9,
      referenceFiles: inputs.length,
      expectedStdoutSha256: sha(output),
      stdout: observed?.stdout,
      scope: a.result.level,
      replay: replay && {
        recorded: replay.recorded,
        heldOut: replay.heldOut,
        generated: replay.generated,
        skipped: replay.skipped,
        witnesses: replay.witnesses,
        mutants: replay.mutants,
        caught: replay.caught,
      },
      exactRecheckAgrees: t?.recheck?.agrees,
      exactMemoryRecheckAgrees: t?.recheck?.resource?.agrees,
    },
    elapsed: t && { ...measurement(t, 'seconds'), speedup: t.speedup },
    memory: t?.resources?.memory && {
      ...measurement(t.resources.memory, 'bytes'),
      saving: t.resources.memory.saving,
    },
    resident: t?.resources?.resident
      ? {
          ...measurement(t.resources.resident, 'bytes'),
          saving: t.resources.resident.saving,
          scope: 'direct-process-peak-working-set',
        }
      : undefined,
  };
}

if (import.meta.main === undefined) throw Error('Use Node 26.15.0 to run this study.');
if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      source: { type: 'string', default: join(repo, 'target/feats/r/vscode') },
      auto: { type: 'boolean' },
      'check-only': { type: 'boolean' },
    },
  });
  const root = realpathSync(values.source);
  const scratch = join(repo, 'target/astra-auto-ram');
  mkdirSync(scratch, { recursive: true });
  const area = mkdtempSync(join(scratch, 'study-')),
    project = join(area, 'project');
  mkdirSync(project);
  console.log(area);
  const env = {
    ...process.env,
    FAST_ANYTHING_HOME: join(area, 'home'),
    TEMP: area,
    TMP: area,
    TMPDIR: area,
    NODE_COMPILE_CACHE: join(area, 'nodecache'),
    NO_COLOR: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
  };
  for (const name of [
    'NODE_OPTIONS',
    'NODE_PATH',
    'NODE_V8_COVERAGE',
    'NODE_TEST_CONTEXT',
    'FORCE_COLOR',
    'GIT_DIR',
    'GIT_WORK_TREE',
  ])
    delete env[name];
  prepare(root, project, env);
  console.log('Verified source, input hashes, test cases and output', output.trim());
  if (!values['check-only']) {
    const invocation = values.auto
      ? args.filter((arg, index) => arg !== '--focus' && args[index - 1] !== '--focus')
      : args;
    const worker = digest(bin);
    const run = spawnSync(
      process.execPath,
      [join(repo, 'dist/cli.js'), invocation[0], '--cwd', project, ...invocation.slice(1)],
      { cwd: repo, env, windowsHide: true, encoding: 'utf8', timeout: 300000, maxBuffer: 16 << 20 },
    );
    if (run.error) throw run.error;
    if (![0, 3].includes(run.status)) throw Error('CLI failed: ' + (run.stderr || run.stdout).slice(-600));
    assert.equal(digest(bin), worker, 'Worker changed while measuring');
    const result = evidence(project, JSON.parse(run.stdout), worker, invocation);
    assert.equal(run.status, result.status === 'keep' ? 0 : 3);
    writeFileSync(join(area, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(result.status, '· peak bytes', result.memory?.before, '→', result.memory?.after);
    if (result.resident)
      console.log('Peak RAM of direct process', result.resident.before, '→', result.resident.after);
    process.exitCode = run.status;
  }
}
