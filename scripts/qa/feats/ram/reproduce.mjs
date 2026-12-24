// Run from the built V4 repository, with the trusted inputs listed in README.md.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { candidate, edit, lf, target } from './edit.mjs';

const here = import.meta.dirname;
const root = resolve(here, '../../../..');
const lab = join(root, 'target/feats');
const scratch = join(root, 'target/astra-ram');
const source = join(lab, 'r/networkx');
const commit = '49ca2290b80c1389eb4d8d8e49dcba73f8fec016';
const inputs = [
  {
    name: 'ca-AstroPh',
    archive: '51bf1e2cace269b884481a8502474efa67c0fd01d998ff7f5a154d7d3e527f27',
    nodes: 18772,
    edges: 198110,
    bytes: 9039738,
    sha256: '8237c3d536667975fde848b112a94bfabeaae0d038466813e0869b08e4259f35',
  },
  {
    name: 'ca-GrQc',
    archive: 'a254442cdf5d684712578b630c2e0d7543518ab154ef2341cabb607572ce7230',
    nodes: 5242,
    edges: 14496,
    bytes: 734569,
    sha256: 'eadb31cbe0f53efaad41f0da02d5b1e946afb21a86ce81f8a1b3dc81a96741bf',
  },
];
const archive = (item) => join(lab, 'data', item.name + '.txt.gz');
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const read = (file) => readFileSync(file, 'utf8');
const fixture = ['fast.toml', 'export_graph.py'];
const { values } = parseArgs({
  options: { 'prepare-only': { type: 'boolean' }, resume: { type: 'string' } },
});
mkdirSync(scratch, { recursive: true });
const dir = values.resume ? resolve(values.resume) : mkdtempSync(join(scratch, 'study-'));
assert.ok(dir.startsWith(scratch + sep + 'study-'));
const project = join(dir, 'project');
const save = (name, data) =>
  writeFileSync(join(dir, name + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const load = (name) => JSON.parse(read(join(dir, name + '.json')));
const env = {
  ...process.env,
  PYTHONNOUSERSITE: '1',
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONUTF8: '1',
  PYTHONHASHSEED: '0',
  PYTHONPATH: [join(scratch, 'python-deps'), join(lab, 'pylibs'), join(lab, 'nx-metadata')].join(delimiter),
  HYPOTHESIS_STORAGE_DIRECTORY: join(dir, 'hypothesis'),
  PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1',
  FAST_ANYTHING_HOME: join(dir, 'home'),
  GIT_TERMINAL_PROMPT: '0',
  TMP: dir,
  TEMP: dir,
  TMPDIR: dir,
  CI: '1',
};
delete env.PYTHONOPTIMIZE;
delete env.PYTEST_ADDOPTS;
function run(cwd, cmd, args, allowed = [0]) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 900000,
    maxBuffer: 32 * 1024 ** 2,
  });
  if (res.error) throw res.error;
  assert.ok(allowed.includes(res.status), res.stderr || res.stdout);
  return res.stdout.trim();
}
function v4(action, ...args) {
  const raw = run(
    root,
    process.execPath,
    [join(root, 'dist/cli.js'), action, '--cwd', project, '--json', ...args],
    action === 'verify' ? [0, 3] : [0],
  );
  writeFileSync(join(dir, action + '.json'), raw + '\n', { flag: 'wx' });
  const result = JSON.parse(raw);
  assert.ok(!result.error, result.error);
  return result;
}
function stage(dest) {
  run(root, 'git', ['clone', '--quiet', '--no-checkout', '--no-hardlinks', '--', source, dest]);
  run(dest, 'git', ['-c', 'core.autocrlf=false', 'checkout', '--detach', '--quiet', commit]);
  assert.equal(run(dest, 'git', ['rev-parse', 'HEAD']), commit);
  for (const f of fixture) copyFileSync(join(here, f), join(dest, f));
  copyFileSync(archive(inputs[0]), join(dest, 'collaboration.txt.gz'));
}
const signature = ({ nodes, edges, bytes, sha256 }) => [nodes, edges, bytes, sha256].join(' ');
function checkInputs(prep) {
  assert.ok(prep.workspace.startsWith(env.FAST_ANYTHING_HOME + sep));
  for (const folder of [project, prep.workspace]) {
    assert.equal(sha(join(folder, 'collaboration.txt.gz')), inputs[0].archive);
    for (const f of fixture) assert.equal(lf(read(join(folder, f))), lf(read(join(here, f))));
  }
  assert.equal(run(project, 'git', ['status', '--porcelain', '--untracked-files=no']), '');
  const original = join(project, target);
  const changed = join(prep.workspace, target);
  assert.equal(lf(read(changed)), candidate(lf(read(original))));
  return [sha(original), sha(changed)];
}
function independent(prep) {
  const hashes = checkInputs(prep);
  const folders = ['unchanged', 'changed'].map((name) => join(dir, name));
  const tests = [];
  const differential = [];
  const check = read(join(here, 'independent.py'));
  for (const [i, folder] of folders.entries()) {
    stage(folder);
    if (i) copyFileSync(join(prep.workspace, target), join(folder, target));
    assert.equal(sha(join(folder, target)), hashes[i]);
    const output = run(folder, 'python', [
      '-B',
      '-m',
      'pytest',
      '-q',
      '-rs',
      '-p',
      'no:cacheprovider',
      '--doctest-modules',
      'networkx/readwrite/tests/test_graphml.py',
      target,
    ]);
    assert.match(output, /64 passed, 1 skipped/);
    assert.match(output, /all tests skipped by \+SKIP option/);
    tests.push({ passed: 64, skipped: 1 });
    const data = JSON.parse(run(folder, 'python', ['-B', '-c', check, 'differential']));
    assert.equal(data.documents, 3110);
    differential.push(data);
    console.log(i ? 'Edited' : 'Original', tests[i], data);
  }
  assert.deepEqual(differential[0], differential[1]);

  // Outside V4, collect direct-process peaks on Windows. The -S control
  // removes the host's site packages and therefore the optional NumPy import.
  const diagnostic = read(join(here, 'working_set.py'));
  const peaks = {};
  for (const [mode, flags] of [
    ['normal', []],
    ['withoutSite', ['-S']],
  ]) {
    peaks[mode] = { base: [], trial: [] };
    for (const i of [0, 1, 1, 0, 0, 1]) {
      const row = run(folders[i], 'python', ['-B', ...flags, '-c', diagnostic]).split(/\r?\n/);
      assert.equal(row.length, 2);
      assert.equal(row[0], signature(inputs[0]));
      const reading = JSON.parse(row[1]);
      if (mode === 'withoutSite') assert.equal(reading.numpy, null);
      peaks[mode][i ? 'trial' : 'base'].push(reading);
    }
    console.log(mode, peaks[mode]);
  }

  for (const item of inputs) {
    const bytes = folders.map((folder) => {
      copyFileSync(archive(item), join(folder, 'collaboration.txt.gz'));
      assert.equal(run(folder, 'python', ['-B', 'export_graph.py']), signature(item));
      assert.equal(run(folder, 'python', ['-B', '-c', check, 'roundtrip']), item.nodes + ' ' + item.edges);
      const file = join(folder, 'collaboration.graphml');
      assert.equal(sha(file), item.sha256);
      return readFileSync(file);
    });
    assert.ok(bytes[0].equals(bytes[1]));
    console.log('Exact file and adjacency round trip', item.name, bytes[0].length);
  }
  return { hashes, tests, differential: differential[0], peaks, inputs };
}
function prepare() {
  stage(project);
  const scan = v4('scan', '--whole');
  v4('plan', '--native', '--session', scan.session);
  const prep = v4('prepare', '--native', '--session', scan.session, '--goal', 'memory', '--focus', target);
  assert.ok(prep.workspace.startsWith(env.FAST_ANYTHING_HOME + sep));
  edit(prep.workspace);
  save('checks', independent(prep));
}
function verify() {
  const prep = load('prepare');
  const checks = load('checks');
  assert.deepEqual(checkInputs(prep), checks.hashes);
  assert.ok(!existsSync(join(dir, 'verify.json')));
  const result = v4(
    'verify',
    '--session',
    prep.session,
    '--attempt',
    prep.attempt.id,
    '--goal',
    'memory',
    '--runs',
    '11',
  );
  const a = result.attempt;
  const r = a.result;
  console.log(result.outcome, result.summary);
  assert.deepEqual(a.paths, [target]);
  assert.deepEqual(a.files[target], checks.hashes);
  assert.equal(r.observed.stdout, 'exact');
  assert.equal(r.observed.files, 1);
  assert.equal(r.level, 'workload');
  const t = r.timing;
  assert.equal(t.goal, 'memory');
  const resident = t.resources.resident;
  if (process.platform === 'win32') {
    assert.equal(resident?.unit, 'bytes');
    assert.ok(resident.before > 0 && resident.after > 0);
  }
  for (const samples of [t.samples, t.resources.memory.samples, ...(resident ? [resident.samples] : [])]) {
    for (const side of ['base', 'trial', 'control']) assert.equal(samples[side].length, 11);
  }
  console.log(run(root, process.execPath, [join(here, '../../recount.mjs'), join(dir, 'verify.json')]));
  const versions = JSON.parse(
    run(project, 'python', [
      '-B',
      '-c',
      'import json,networkx,sys,pytest,lxml; print(json.dumps(dict(networkx=networkx.__version__,python=sys.version.split()[0],pytest=pytest.__version__,lxml=lxml.__version__)))',
    ]),
  );
  const worker = join(root, 'bin', process.platform === 'win32' ? 'fa-worker.exe' : 'fa-worker');
  const measured = {
    verifiedAt: a.verifiedAt,
    edit: a.implementation,
    sourceFile: target,
    sourceSha256: a.files[target][0],
    candidateSha256: a.files[target][1],
    patchSha256: a.patch,
    status: r.status,
    scope: r.level,
    stdout: r.observed.stdout,
    filesCompared: r.observed.files,
    goal: t.goal,
    maxSlowdown: t.maxSlowdown,
    minGain: t.minGain,
    before: t.before,
    after: t.after,
    speedup: t.speedup,
    low: t.low,
    high: t.high,
    noise: t.noise,
    samples: t.samples,
    memory: t.resources.memory,
    resident: resident ? { ...resident, scope: 'direct-process-peak-working-set' } : undefined,
    cpu: t.resources.cpu,
  };
  save('evidence', {
    commit,
    host: { platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model },
    versions: {
      ...versions,
      node: process.version,
      v4: JSON.parse(read(join(root, 'package.json'))).version,
    },
    workerSha256: sha(worker),
    workloadSha256: sha(join(here, 'export_graph.py')),
    inputs: checks.inputs,
    tests: checks.tests,
    differential: checks.differential,
    peaks: checks.peaks,
    measured,
  });
  console.log('Memory', measured.memory);
  if (resident) console.log('Peak RAM of direct process', resident.before, '→', resident.after);
  if (r.status !== 'keep') process.exitCode = 3;
}
console.log('Study directory', dir);
assert.equal(run(source, 'git', ['rev-parse', 'HEAD']), commit);
for (const item of inputs) assert.equal(sha(archive(item)), item.archive);
if (!values.resume) prepare();
if (!values['prepare-only']) verify();
