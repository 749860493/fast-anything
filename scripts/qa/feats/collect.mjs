// Manual release tooling for this specific evidence set. Read only the
// explicitly selected study directories. Never publish or copy whole CLI logs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { validate } from './validate.mjs';
import { comparison } from '../corpus/summary-v4.mjs';

const root = resolve(import.meta.dirname, '../../..');
const output = join(root, 'docs/benchmarks/v4-real.json');
const lab = join(root, 'target/feats');
const read = (f) => JSON.parse(readFileSync(join(lab, f + '.json'), 'utf8'));
const sha = (f) =>
  createHash('sha256')
    .update(readFileSync(join(lab, f)))
    .digest('hex');
const options = Object.fromEntries(
  ['networkx', 'vscode', 'builtin', 'monaco', 'zod'].map((key) => [key, { type: 'string' }]),
);
const { values } = parseArgs({ options });
for (const key of Object.keys(options))
  assert.match(values[key] ?? '', /^study-[a-zA-Z0-9_-]+$/, 'Provide --' + key + ' study-DIR');
function pick(record, keys) {
  return Object.fromEntries(keys.map((k) => [k, record[k]]));
}
function samples(src) {
  return pick(src, ['base', 'control', 'trial']);
}
function trial(file, name) {
  const view = read(file);
  const a = view.attempt ?? view.attempts[0];
  const result = a.result;
  const t = result.timing;
  assert.equal(view.winner, a.id);
  assert.deepEqual(a.paths, [name]);
  assert.equal(result.observed.stdout, 'exact');
  assert.equal(t.goal, 'speed');
  execFileSync(process.execPath, [join(import.meta.dirname, '../recount.mjs'), join(lab, file + '.json')], {
    windowsHide: true,
  });
  const resource = (key) => {
    const row = t.resources[key];
    return {
      ...pick(row, ['unit', 'before', 'after', 'low', 'high', 'noise']),
      samples: samples(row.samples),
    };
  };
  return {
    verifiedAt: a.verifiedAt,
    edit: a.implementation,
    sourceFile: name,
    sourceSha256: a.files[name][0],
    candidateSha256: a.files[name][1],
    patchSha256: a.patch,
    status: result.status,
    scope: result.level,
    stdout: result.observed.stdout,
    filesCompared: result.observed.files,
    ...pick(t, ['before', 'after', 'speedup', 'low', 'high', 'noise', 'minGain']),
    samples: samples(t.samples),
    cpu: resource('cpu'),
    memory: resource('memory'),
    io: Object.fromEntries(['read', 'write'].map((key) => [key, samples(t.resources[key].samples)])),
  };
}
const vdir = 'code-lab/' + values.vscode + '/';
const vs = read(vdir + 'result');
const helper = read('code-lab/' + values.builtin + '/result');
for (const c of [vs, helper]) {
  assert.ok(c.completed);
  assert.deepEqual(c.originalTests, c.candidateTests);
  assert.deepEqual(c.baseline, c.candidate);
  assert.deepEqual(c.candidate, vs.candidate);
  assert.equal(c.commit, vs.commit);
  for (const name of [
    'benchmark.mjs',
    'search.mjs',
    'check.mjs',
    'data.json',
    'src/vs/base/common/filters.ts',
  ]) {
    assert.equal(c.hashes[name], vs.hashes[name]);
  }
}
const vscode = {
  ...pick(vs, ['commit', 'version', 'modules']),
  ...pick(vs.baseline, ['queries', 'paths', 'matches', 'calls', 'sha256']),
  inputsSha256: vs.hashes['data.json'],
  tests: pick(vs.originalTests, ['pass', 'fail', 'skipped']),
  differential: pick(vs.differential, [
    'seed',
    'calls',
    'hits',
    'misses',
    'offsetHits',
    'retained',
    'sha256',
    'sourceSha256',
  ]),
  automatic: trial('code-lab/' + values.builtin + '/go', 'src/vs/base/common/filters.ts'),
  measured: trial(vdir + 'verify', 'src/vs/base/common/filters.ts'),
};
const nx = read('nx-lab/' + values.networkx + '/checks');
const networkx = {
  commit: nx.rev,
  version: '3.7',
  graphs: nx.graphs,
  tests: nx.testCounts,
  cases: nx.cases.map((c) => pick(c, ['name', 'nodes', 'links', 'inputSha256', 'bytes', 'sha256'])),
  measured: trial('evidence/nx-final', 'networkx/algorithms/cluster.py'),
};
assert.equal(nx.sourceSha256, networkx.measured.sourceSha256);
assert.equal(nx.trialSha256, networkx.measured.candidateSha256);
const py = read('pyg-lab/check');
const pygments = {
  commit: py.pygments,
  version: '2.21.0',
  corpus: py.lodash,
  tests: ['base', 'trial'].map((k) => Number(/^(\d+) passed in /.exec(py.tests[k])?.[1])),
  cases: py.cases.map((c) => {
    assert.equal(c.baseSha256, c.trialSha256);
    return {
      ...pick(c, ['commit', 'source', 'lexer', 'formatter', 'inputBytes', 'inputSha256', 'outputBytes']),
      sha256: c.baseSha256,
    };
  }),
  measured: trial('pyg-lab/verify', 'pygments/lexer.py'),
};
assert.equal(py.baseFileSha256, pygments.measured.sourceSha256);
assert.equal(py.trialFileSha256, pygments.measured.candidateSha256);
const zdir = 'zod-lab/' + values.zod + '/';
const zcheck = read(zdir + 'checks');
const zrun = read(zdir + 'auto');
const edit = zrun.attempts[0];
assert.equal(zrun.attempts.length, 1);
assert.equal(edit.choice.rewrite.id, 'membership');
assert.equal(edit.patch, zcheck.patchSha256);
const zod = {
  version: '4.1.12',
  ...pick(zcheck, ['commit', 'driverSha256', 'sha256', 'compiler']),
  tests: pick(zcheck.tests, ['files', 'tests', 'passed', 'failed', 'skipped', 'testNamesSha256']),
  types: pick(zcheck.types, ['files', 'sha256']),
  differential: pick(zcheck.differential, ['cases', 'parses', 'sha256']),
  replay: pick(edit.result.replay, ['recorded', 'generated', 'caught', 'mutants']),
  measured: trial(zdir + 'auto', 'packages/zod/src/v4/core/util.ts'),
};
const history = [
  ['networkx', 'evidence/nx-dev', 'Reusable triangle map'],
  ['networkx', 'evidence/nx-dev-2', 'Forward intersections'],
  ['pygments', 'pyg-lab/verify-discovery', 'Short ordered-rule run'],
  ['vscode', 'code-lab/study-2pnsvV/result', 'Short built-in run'],
].map(([project, path, change]) => {
  const v = read(path);
  const r = v.attempt?.result ?? v.result;
  return {
    project,
    change,
    status: r.status,
    ...pick(r.timing, ['speedup', 'memoryRatio', 'low', 'noise']),
    runs: r.timing.samples.base.length,
  };
});
const mon = read('monaco-lab/' + values.monaco + '/result');
const method = (m) =>
  pick(m, ['codec', 'quality', 'verified', 'unchanged', 'transferBytes', 'storedBytes', 'manifestSha256']);
const monaco = {
  ...pick(mon, ['version', 'integrity', 'files', 'originalBytes', 'zlib']),
  gzip: method(mon.gzip),
  brotli: method(mon.brotli),
  mixed: method(mon.mixed),
};
const leak = JSON.parse(readFileSync(join(import.meta.dirname, 'leak/results.json'), 'utf8'));
const debug = {
  ...pick(leak, [
    'warmupCalls',
    'callsPerBatch',
    'measuredBatches',
    'detectionFloorBytes',
    'passesPerInvocation',
    'invocationsPerVariant',
    'dependency',
  ]),
  results: leak.results.map((r) => ({
    ...pick(r, [
      'mode',
      'variant',
      'commit',
      'verdict',
      'meanGrowthBytes',
      'meanTrendBytesPerCall',
      'aliveOf500',
      'upstreamTestsPassed',
    ]),
    samples: r.measurements.flatMap((m) =>
      m.passes.map((p) => pick(p, ['status', 'trendBytesPerCall', 'changeSinceWarmupBytes'])),
    ),
  })),
};
const probe = read('blender-lab/resources-gpu-live').resources;
execFileSync(
  process.execPath,
  [join(import.meta.dirname, '../recount.mjs'), join(lab, 'blender-lab/resources-gpu-live.json')],
  { windowsHide: true },
);
const diff = execFileSync(
  'python',
  [
    '-B',
    '-c',
    [
      'from PIL import Image',
      'import json, hashlib',
      'def pixels(file):',
      '    with Image.open(file) as im:',
      '        assert im.mode=="RGBA" and im.size==(320,180)',
      '        return im.tobytes()',
      'a,b=[pixels(f"{d}/frame-0002.png") for d in ("before","after")]',
      'channels=[i for i in range(len(a)) if a[i]!=b[i]]',
      'i=channels[0]',
      'print(json.dumps(dict(differences=len(channels),x=i//4%320,y=i//1280,channel="RGBA"[i%4],before=a[i],after=b[i],rgbaSha256=[hashlib.sha256(v).hexdigest() for v in (a,b)])))',
    ].join('\n'),
  ],
  { windowsHide: true, cwd: join(lab, 'blender-lab'), encoding: 'utf8' },
);
const blender = {
  version: '5.3.1',
  scene: 'Classroom',
  archiveSha256: sha('blender-lab/assets/classroom.zip'),
  samples: probe.samples,
  stillSha256: sha('blender-lab/still-probe-2/frame-0001.png'),
  directGpu: {
    ...pick(probe.directGpu, ['scope', 'processCounts']),
    gpuMs: probe.directGpu.gpu.samples,
    vramBytes: probe.directGpu.vram.samples,
  },
  frame2: JSON.parse(diff),
};
assert.equal(blender.stillSha256, sha('blender-lab/combined/frame-0001.png'));
const corpus = JSON.parse(readFileSync(join(root, 'docs/benchmarks/v4-windows-x64.json'), 'utf8'));
const { scans, named, planned } = comparison(corpus);
const scanner = {
  scans,
  named,
  planned,
  builds: corpus.meta.builds,
  projects: corpus.results.map((r) => {
    const rows = (mode) =>
      Object.fromEntries(
        ['v3', 'v4-cold', 'v4-warm'].map((k) => [
          k,
          r.samples
            .filter((s) => s.version === mode && s.kind === k)
            .toSorted((a, b) => a.round - b.round)
            .map((s) => s.ms),
        ]),
      );
    return { id: r.id, commit: r.hash, full: rows('full'), quick: rows('quick') };
  }),
};
const result = {
  scanner,
  schema: 1,
  date: '2026-12-16',
  version: vs.cli,
  environment: {
    ...pick(vs, ['platform', 'arch', 'cpu', 'node', 'loader']),
    python: nx.python,
    ramGiB: 16,
    gpu: 'NVIDIA GeForce RTX 3050',
  },
  networkx,
  vscode,
  pygments,
  zod,
  debug,
  monaco,
  blender,
  history,
};
validate(result);
const text = JSON.stringify(result, null, 2) + '\n';
writeFileSync(output, text);
console.log('Verified evidence written to docs/benchmarks/v4-real.json', text.length, 'characters');
