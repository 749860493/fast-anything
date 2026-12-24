// Trusted local checkout only. Never run this script in a NetworkX worktree.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { candidate, edit, target } from './edit.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../../../..');
const lab = join(root, 'target', 'feats');
const rev = '49ca2290b80c1389eb4d8d8e49dcba73f8fec016';
const inputs = [
  [
    'ca-AstroPh',
    '51bf1e2cace269b884481a8502474efa67c0fd01d998ff7f5a154d7d3e527f27',
    'eacf82f0a01c4503921c71cc615b3808f3820c2fbf02318653b21f77645f3112',
  ],
  [
    'ca-GrQc',
    'a254442cdf5d684712578b630c2e0d7543518ab154ef2341cabb607572ce7230',
    '0ef2cb73293309f61c8a89d03612009468bf470894c431dbff0c674c2fc51455',
  ],
];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const lf = (s) => s.replaceAll('\r\n', '\n');
const nameOf = (name) => name + '.txt.gz';
const archive = (name) => join(lab, 'data', nameOf(name));

function run(cwd, command, args, env = process.env, allowed = [0]) {
  const r = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 900000,
    maxBuffer: 32 * 1024 ** 2,
  });
  if (r.error) throw r.error;
  assert.ok(allowed.includes(r.status), r.stderr || r.stdout);
  return r.stdout;
}
function pinned(repo) {
  assert.equal(run(repo, 'git', ['rev-parse', 'HEAD']).trim(), rev);
  assert.equal(run(repo, 'git', ['status', '--porcelain', '--untracked-files=no']), '');
}
async function getData(download) {
  for (const [name, digest] of inputs) {
    const file = archive(name);
    if (download && !existsSync(file)) {
      const res = await fetch('https://snap.stanford.edu/data/' + nameOf(name), {
        signal: AbortSignal.timeout(120000),
      });
      assert.equal(res.status, 200);
      const data = Buffer.from(await res.arrayBuffer());
      assert.equal(sha(data), digest);
      mkdirSync(join(lab, 'data'), { recursive: true });
      writeFileSync(file, data, { flag: 'wx' });
    }
    assert.equal(sha(readFileSync(file)), digest);
  }
}
function createStudy() {
  const dir = join(lab, 'nx-lab');
  mkdirSync(dir, { recursive: true });
  return mkdtempSync(join(dir, 'study-'));
}
function environment(dir) {
  const env = {
    ...process.env,
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONHASHSEED: '0',
    PYTHONUTF8: '1',
    PYTHONPATH: [join(lab, 'pylibs'), join(lab, 'nx-metadata')].join(delimiter),
    PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1',
    HYPOTHESIS_STORAGE_DIRECTORY: join(dir, 'hypothesis'),
    CI: '1',
    FAST_ANYTHING_HOME: join(dir, 'home'),
    GIT_TERMINAL_PROMPT: '0',
  };
  delete env.PYTHONOPTIMIZE;
  delete env.PYTEST_ADDOPTS;
  return env;
}
function stage(source, folder, env) {
  run(
    root,
    'git',
    ['clone', '--quiet', '--no-checkout', '--no-hardlinks', '--local', '--', source, folder],
    env,
  );
  run(folder, 'git', ['-c', 'core.autocrlf=false', 'checkout', '--detach', '--quiet', rev], env);
  pinned(folder);
  for (const file of ['analyze.py', 'fast.toml']) copyFileSync(join(here, file), join(folder, file));
  copyFileSync(archive(inputs[0][0]), join(folder, nameOf(inputs[0][0])));
}
export async function independent({ source, trial, result, dir = createStudy() }) {
  await getData(false);
  pinned(source);
  const env = environment(dir);
  const { attempt } = result;
  assert.deepEqual(attempt.paths, [target]);
  const original = readFileSync(join(source, target));
  const changed = readFileSync(join(trial, target));
  assert.deepEqual(attempt.files[target], [sha(original), sha(changed)]);
  assert.equal(lf(changed.toString()), candidate(lf(original.toString())));
  for (const folder of [source, trial]) {
    assert.equal(sha(readFileSync(join(folder, nameOf(inputs[0][0])))), inputs[0][1]);
    for (const f of ['analyze.py', 'fast.toml'])
      assert.equal(lf(readFileSync(join(folder, f), 'utf8')), lf(readFileSync(join(here, f), 'utf8')));
  }
  const projects = [join(dir, 'unchanged'), join(dir, 'changed')];
  const testCounts = [];
  for (const p of projects) {
    stage(source, p, env);
    writeFileSync(join(p, target), p === projects[0] ? original : changed);
    const tests = run(
      p,
      'python',
      [
        '-B',
        '-m',
        'pytest',
        '-q',
        '-p',
        'no:cacheprovider',
        '--doctest-modules',
        'networkx/algorithms/tests/test_cluster.py',
        target,
      ],
      env,
    );
    assert.match(tests, /\b63 passed in /);
    testCounts.push(63);
  }
  const oracle = run(
    projects[1],
    'python',
    ['-B', '-c', readFileSync(join(here, 'independent.py'), 'utf8')],
    env,
  );
  assert.match(oracle, /passed 33986 whole graph checks/);
  const cases = [];
  for (const [name, inputSha256, expected] of inputs) {
    const rows = projects.map((p) => {
      copyFileSync(archive(name), join(p, nameOf(inputs[0][0])));
      const stdout = run(p, 'python', ['-B', 'analyze.py'], env);
      const data = readFileSync(join(p, 'clustering.json'));
      assert.equal(sha(data), expected);
      return { data, stdout };
    });
    assert.ok(rows[0].data.equals(rows[1].data));
    assert.equal(rows[0].stdout, rows[1].stdout);
    const { nodes, links } = JSON.parse(rows[0].data);
    cases.push({ name, nodes, links, inputSha256, bytes: rows[0].data.length, sha256: expected });
  }
  const proof = {
    rev,
    testCounts,
    graphs: 33986,
    cases,
    sourceSha256: sha(original),
    trialSha256: sha(changed),
    python: run(root, 'python', ['-V'], env).trim(),
  };
  writeFileSync(join(dir, 'checks.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  console.log(dir, proof);
  return proof;
}
async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      fetch: { type: 'boolean' },
      runs: { type: 'string', default: '11' },
    },
  });
  assert.match(values.runs, /^([3-9]|[1-9]\d|100)$/);
  const source = resolve(values.source ?? join(lab, 'r', 'networkx'));
  pinned(source);
  await getData(values.fetch);
  const dir = createStudy();
  const project = join(dir, 'project');
  const env = environment(dir);
  console.log('Study directory', dir);
  stage(source, project, env);
  function v4(file, action, ...args) {
    const raw = run(
      root,
      process.execPath,
      [join(root, 'dist', 'cli.js'), action, '--cwd', project, '--json', ...args],
      env,
      action === 'verify' ? [0, 3] : [0],
    );
    writeFileSync(join(dir, file + '.json'), raw, { flag: 'wx' });
    const data = JSON.parse(raw);
    assert.ok(!data.error, data.error);
    return data;
  }
  const profile = v4('profile', 'scan', '--quick');
  const found = profile.scan.issues.find(
    (i) => i.kind === 'hot-compute' && i.targets.some((t) => t.name === 'clustering' && t.file === target),
  );
  console.log('Clustering CPU region', found?.share ?? 'unavailable');
  const scan = v4('scan', 'scan', '--whole');
  const prep = v4('prepare', 'prepare', '--session', scan.session, '--native', '--focus', target);
  assert.ok(prep.workspace.startsWith(env.FAST_ANYTHING_HOME + sep));
  edit(prep.workspace);
  const result = v4(
    'verify',
    'verify',
    '--session',
    scan.session,
    '--attempt',
    prep.attempt.id,
    '--runs',
    values.runs,
  );
  console.log(result.outcome, result.summary);
  await independent({ source: project, trial: prep.workspace, result, dir });
  if (result.attempt.result.status !== 'keep') process.exitCode = 3;
}
if (import.meta.main) await main();
