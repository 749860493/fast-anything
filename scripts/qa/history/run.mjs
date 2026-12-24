// Run the actual PR CLI over chronological snapshots, plus matched negative and behavior controls.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { files, digests, identifyBuild } from './identity.mjs';
import { parseArgs } from 'node:util';
import { version as esbuild } from 'esbuild';
import {
  root,
  lab,
  sources,
  materialize,
  json,
  hash,
  write,
  env,
  task,
  modes,
  policy,
  project,
} from './fixtures.mjs';

const { values } = parseArgs({
  options: {
    fetch: { type: 'boolean' },
    only: { type: 'string', multiple: true },
    cli: { type: 'string' },
    kind: { type: 'string', multiple: true },
    reverse: { type: 'boolean' },
  },
});
let selected = sources.filter((x) => !values.only || values.only.includes(x.id));
if (values.reverse) selected = selected.reverse();
assert.ok(
  selected.length && (!values.only || selected.length === values.only.length),
  'Unknown or duplicate case.',
);
const kinds = values.kind ?? ['history', 'control', 'semantics'];
assert.ok(kinds.every((k) => ['history', 'control', 'semantics'].includes(k)));
mkdirSync(lab, { recursive: true });
for (const study of selected) await materialize(study, values.fetch);
if (values.fetch) {
  console.log('Verified all requested source digests.');
  process.exit(0);
}
const cli = resolve(values.cli ?? join(root, 'dist', 'cli.js'));
const area = mkdtempSync(join(lab, 'review-'));
console.log('Evidence', area);
const runtime = { ...env, FAST_ANYTHING_HOME: join(area, 'sessions') };
const exec = (file, args, cwd) =>
  execFileSync(file, args, {
    cwd,
    env: runtime,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
    maxBuffer: 16000000,
  }).trim();
const git = (cwd, ...args) =>
  exec(
    'git',
    [
      '-c',
      'user.name=Local review',
      '-c',
      'user.email=local@checks.invalid',
      '-c',
      'core.hooksPath=' + env.GIT_CONFIG_GLOBAL,
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.filemode=false',
      '-c',
      'gc.auto=0',
      ...args,
    ],
    cwd,
  );
const meta = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  cpu: cpus()[0].model,
  logicalCPUs: cpus().length,
  memoryBytes: totalmem(),
  version: exec(process.execPath, [cli, '--version'], root),
  esbuild,
  ...identifyBuild(cli),
  order: selected.map((x) => x.id),
  kinds,
  started: new Date().toISOString(),
};
write(area, 'machine.json', json(meta));

function observe(dir, study, kind) {
  const outputs = {};
  const probe = (mode) => JSON.parse(exec(process.execPath, task(mode).slice(1), dir));
  if (kind === 'semantics') outputs.semantics = probe('semantics');
  else if (kind === 'history') {
    for (const mode of modes[study.driver]) outputs[mode] = probe(mode);
    if (['debug', 'zod'].includes(study.driver)) outputs.weak = probe('weak');
  }
  return outputs;
}
function prepare(area, study, kind) {
  const name = study.id + '-' + kind;
  const dir = join(area, name);
  project(study, 'before', dir);
  const input = files(dir);
  const before = digests(dir);
  const a = observe(dir, study, kind);
  const plan = policy(study, kind);
  write(dir, '.github/fast-anything.json', json(plan));
  const run = (...args) => git(dir, ...args);
  run('init', '-q', '--template=', '-b', 'baseline');
  const commit = (message) => {
    run('add', '--all');
    run('commit', '--quiet', '-m', message);
    return run('rev-parse', 'HEAD');
  };
  const base = commit(study.before.sha);
  run('switch', '--quiet', '-c', 'submitted');
  let after = before,
    b = {};
  if (kind === 'control') write(dir, 'review-note.md', 'Control. The runtime and inputs are unchanged.\n');
  else {
    const next = join(area, name + '-input');
    project(study, 'after', next);
    assert.deepEqual(files(next), input);
    after = digests(next);
    assert.notEqual(before, after);
    for (const path of input) copyFileSync(join(next, path), join(dir, path));
    b = observe(dir, study, kind);
    if (kind === 'semantics') assert.notDeepEqual(a.semantics, b.semantics);
    else for (const mode of modes[study.driver]) assert.deepEqual(a[mode], b[mode], mode);
  }
  const head = commit(kind === 'control' ? 'Control' : study.after.sha);
  const changed = run('diff', '--name-only', base, head).split('\n');
  if (kind === 'control') assert.deepEqual(changed, ['review-note.md']);
  else assert.ok(changed.every((f) => f.startsWith('runtime/') || f === 'subject.ts'));
  return {
    dir,
    record: { id: study.id, kind, base, head, changed, before, after, observations: [a, b], policy: plan },
  };
}

for (const kind of kinds)
  for (const study of selected) {
    if (kind === 'semantics' && ![440, 68743].includes(study.pr)) continue;
    const name = study.id + '-' + kind;
    console.log(new Date().toISOString(), name);
    const { dir, record } = prepare(area, study, kind);
    const patch = join(area, name + '.patch');
    const r = spawnSync(
      process.execPath,
      [cli, 'pr', '--base', record.base, '--head', record.head, '--json', '--details', '--patch', patch],
      { cwd: dir, env: runtime, encoding: 'utf8', windowsHide: true, timeout: 530000, maxBuffer: 16000000 },
    );
    if (r.stderr) write(area, name + '.log', r.stderr);
    assert.ifError(r.error);
    assert.ok([0, 3].includes(r.status), r.stderr.slice(-500) || r.stdout.slice(-500));
    const report = JSON.parse(r.stdout);
    assert.equal(report.baseline, record.base);
    assert.equal(report.head, record.head);
    assert.equal(report.protectedInput, false);
    assert.equal(report.action, 'pr');
    assert.equal(report.policyHash, hash(json(record.policy)));
    assert.equal(report.checks.length, record.policy.workloads.length);
    assert.equal(existsSync(patch), report.suggestion?.status === 'verified');
    if (existsSync(patch)) {
      assert.equal(hash(readFileSync(patch)), report.suggestion.sha256);
      git(dir, 'apply', '--check', patch);
    }
    assert.equal(git(dir, 'status', '--porcelain'), '');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), record.head);
    write(area, name + '.json', json({ ...record, exit: r.status, report }));
    console.log(
      '  ',
      report.status,
      report.suggestion?.reason ?? report.suggestion?.status ?? '',
      report.diagnosis?.hotspot?.name ?? '',
    );
    for (const c of report.checks)
      console.log(
        '  ',
        c.id,
        c.status,
        c.reason ?? '',
        c.rows
          .map(
            (m) =>
              m.metric +
              ' ' +
              (m.change === undefined ? 'n/a' : (m.change * 100).toFixed(1) + '%') +
              ' ' +
              m.status,
          )
          .join(' | '),
      );
  }
console.log('Completed', area);
