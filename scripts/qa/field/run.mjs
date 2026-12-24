// Replay only pinned, reviewed changes. Nothing in this script writes to GitHub.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { env, hash, json, root, write } from '../history/fixtures.mjs';
import { digests } from '../history/identity.mjs';
import { fetchInputs, here, lab, names, pins, prepare } from './prepare.mjs';

const { values: flags } = parseArgs({
  options: {
    fetch: { type: 'boolean' },
    only: { type: 'string', multiple: true },
    kind: { type: 'string', multiple: true },
    cli: { type: 'string' },
    reverse: { type: 'boolean' },
    preview: { type: 'boolean' },
  },
});
const selected = flags.only ?? names.slice();
assert.ok(
  selected.length && new Set(selected).size === selected.length && selected.every((n) => names.includes(n)),
);
if (flags.reverse) selected.reverse();
const kinds = {
  semver: [
    'history',
    'behavior',
    'control',
    'repair',
    'recheck',
    'long-control',
    'long-recheck',
    'refined-repair',
    'refined-recheck',
    'long-refined-recheck',
  ],
  attrs: ['as-submitted', 'history', 'control'],
  shrink: ['as-submitted', 'strict', 'history', 'control'],
};
const cases = selected.flatMap((name) =>
  kinds[name].filter((k) => !flags.kind || flags.kind.includes(k)).map((kind) => ({ name, kind })),
);
assert.ok(cases.length && (!flags.kind || flags.kind.every((k) => cases.some((c) => c.kind === k))));
mkdirSync(lab, { recursive: true });
if (flags.fetch) {
  await fetchInputs(selected);
  console.log('Pinned sources and corpus verified.');
  process.exit(0);
}
const cli = resolve(flags.cli ?? join(root, 'dist', 'cli.js'));
const area = mkdtempSync(join(lab, flags.preview ? 'preview-' : 'review-'));
const runtime = {
  ...env,
  FAST_ANYTHING_HOME: join(area, 'sessions'),
  CARGO_NET_OFFLINE: 'true',
  CARGO_BUILD_JOBS: '4',
  CARGO_PROFILE_RELEASE_LTO: 'off',
  CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '16',
  CARGO_INCREMENTAL: '0',
};
const fileHash = (p) => hash(readFileSync(p));
function execute(cmd, args, cwd = root, allowed = [0]) {
  const r = spawnSync(cmd, args, {
    cwd,
    env: runtime,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 540000,
    maxBuffer: 16000000,
  });
  if (r.error) throw r.error;
  if (!allowed.includes(r.status))
    throw new Error(cmd + ' exited ' + r.status + ' ' + r.stderr.slice(-800));
  return { code: r.status, out: r.stdout.trim() };
}
const node = process.execPath;
const version = (cmd, args = ['--version']) => execute(cmd, args).out;
const meta = {
  version: version(node, [cli, '--version']),
  cli: fileHash(cli),
  dist: digests(dirname(cli)),
  worker: fileHash(
    join(dirname(cli), '../bin', process.platform === 'win32' ? 'fa-worker.exe' : 'fa-worker'),
  ),
  node: process.version,
  python: selected.includes('attrs') ? version('python') : undefined,
  rust: selected.includes('shrink') ? version('rustc') : undefined,
  platform: process.platform,
  arch: process.arch,
  cpu: cpus()[0].model,
  logicalCPUs: cpus().length,
  memory: totalmem(),
  pins: fileHash(join(here, 'pins.json')),
  started: new Date().toISOString(),
  cases,
};
write(area, 'machine.json', json(meta));
console.log('Evidence', area);
for (const { name, kind } of cases) {
  const x = prepare(area, name, kind);
  const title = name + '-' + kind;
  const args = [cli, 'pr', '--base', x.base, '--head', x.head, '--json', '--details'];
  const preview = JSON.parse(execute(node, [...args, '--dry-run'], x.dir).out);
  for (const [key, value] of Object.entries({
    status: 'preview',
    base: x.base,
    baseline: x.base,
    head: x.head,
    policyHash: x.policyHash,
    changedFiles: x.changed.length,
    protectedInput: kind === 'as-submitted',
  }))
    assert.equal(preview[key], value, key);
  assert.deepEqual(
    preview.workloads.map((w) => w.id),
    x.plan.workloads.map((w) => w.id),
  );
  assert.deepEqual(preview.omitted, []);
  const inputs = {
    project: name,
    kind,
    before: kind.endsWith('repair') ? pins.projects[name].after : pins.projects[name].before,
    ...(x.patch ? { patch: hash(x.patch), author: 'coding agent' } : {}),
    after: ['control', 'long-control'].includes(kind)
      ? pins.projects[name].before
      : pins.projects[name].after,
    changed: x.changed,
    plan: x.plan,
    driver: x.driverHash,
    preview,
  };
  write(area, title + '-plan.json', json(inputs));
  if (x.patch) write(area, title + '.patch', x.patch);
  console.log(title, 'plan', x.changed.length, 'files', preview.protectedInput ? 'protected' : 'selected');
  if (flags.preview) continue;
  const result = execute(node, args, x.dir, [0, 3]);
  const report = JSON.parse(result.out);
  write(area, title + '.json', json({ code: result.code, report }));
  for (const key of [
    'base',
    'baseline',
    'head',
    'policyHash',
    'omitted',
    'workloads',
    'changedFiles',
    'protectedInput',
  ])
    assert.deepEqual(report[key], preview[key], key);
  assert.equal(result.code, report.status === 'pass' ? 0 : 3);
  assert.equal(report.checks.length, x.plan.workloads.length);
  console.log(
    title,
    report.status,
    report.checks.map((c) => [
      c.id,
      c.status,
      c.reason ?? '',
      ...c.rows.map((r) => r.metric + ' ' + (r.change * 100).toFixed(1) + '%'),
    ]),
  );
}
