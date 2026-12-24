// Manual experiment on trusted, pinned projects. Run on an idle machine.
// Never re-use a partial sample or let another project's index prime this pair.
import { cpus, release } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dir, repo, git, stage, execute, hash } from './checkout.mjs';
import { checkWorkload, median, sample } from './measure.mjs';

const { values: flags, positionals: ids } = parseArgs({
  allowPositionals: true,
  options: {
    v3: { type: 'string' },
    v4: { type: 'string' },
    rounds: { type: 'string', default: '3' },
    lab: { type: 'string' },
    name: { type: 'string', default: 'v4-comparison' },
    mode: { type: 'string', default: 'both' },
    help: { type: 'boolean' },
  },
});
if (flags.help) {
  console.log(
    'npm run benchmark:v4 -- --v3 DIR [--v4 DIR] [--rounds 3] [--lab DIR] [--name RUN] [--mode full|quick|both] [zod vscode ...]',
  );
  process.exit(0);
}
const rounds = Number(flags.rounds);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw Error('Use 1 to 10 rounds.');
if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(flags.name)) throw Error('Invalid run name.');
if (!['full', 'quick', 'both'].includes(flags.mode)) throw Error('Unknown scan mode.');
if (!flags.v3) throw Error('Pass --v3 with the path to a built V3 checkout.');
const v3 = realpathSync(flags.v3);
const v4 = flags.v4 ? realpathSync(flags.v4) : repo;
const modes = flags.mode === 'both' ? ['full', 'quick'] : [flags.mode];
const base = resolve(flags.lab ?? join(repo, 'target', 'qa', 'repositories'));
mkdirSync(base, { recursive: true });
const lab = realpathSync(base);
const output = join(lab, flags.name + '.json');
const store = join(lab, 'store', flags.name);
if (existsSync(output) || existsSync(store))
  throw Error('Choose a fresh run name for both cold and warm trials.');
const revisions = JSON.parse(readFileSync(join(dir, 'revisions.json'), 'utf8'));
if (ids.some((id) => !revisions.some((item) => item.id === id)))
  throw Error('Unknown project. Check revisions.json.');
const selected = revisions.filter((item) => !ids.length || ids.includes(item.id));
const series = ['v3', 'v4-cold', 'v4-warm'];
function fingerprint(root, major) {
  const dist = join(root, 'dist');
  const check = execute(process.execPath, [join(dist, 'cli.js'), '--version'], lab);
  const version = check.out.trim();
  if (!check.ok || !version.startsWith(major + '.')) throw Error('Build V' + major + ' first.');
  const files = readdirSync(dist, { recursive: true })
    .filter((file) => file.endsWith('.js'))
    .sort();
  const coordinator = hash(
    JSON.stringify(files.map((file) => [file.replaceAll('\\', '/'), hash(readFileSync(join(dist, file)))])),
  );
  const worker = hash(
    readFileSync(join(root, 'bin', 'fa-worker' + (process.platform === 'win32' ? '.exe' : ''))),
  );
  return { version, coordinator, worker };
}
const builds = () => ({ v3: fingerprint(v3, 3), v4: fingerprint(v4, 4) });
const report = {
  schema: 1,
  started: new Date().toISOString(),
  meta: {
    platform: process.platform,
    arch: process.arch,
    os: release(),
    cpu: cpus()[0]?.model.trim(),
    node: process.version,
    python: execute('python', ['--version'], lab).out.trim(),
    git: git(lab, ['--version']),
    loader: JSON.parse(readFileSync(join(repo, 'node_modules', 'tsx', 'package.json'), 'utf8')).version,
    builds: builds(),
    rounds,
    modes,
    projects: selected.map((p) => p.id),
  },
  results: [],
};
mkdirSync(store, { recursive: true });
function save() {
  writeFileSync(output + '.tmp', JSON.stringify(report, null, 2) + '\n');
  renameSync(output + '.tmp', output);
}
function summary(samples, mode, kind) {
  const all = samples.filter((s) => s.version === mode && s.kind === kind);
  const ok = all.filter((s) => !s.failed && s.output);
  return {
    samples: all.length,
    outputs: ok.length,
    named: ok.filter((s) => s.top).length,
    planned: ok.filter((s) => s.planOk).length,
    automatic: ok.filter((s) => s.focus?.automatic).length,
    medianMs: ok.length === rounds ? median(ok.map((s) => s.ms)) : null,
  };
}
for (const [i, task] of selected.entries()) {
  const project = stage(lab, task);
  const tracked = new Set(git(project.root, ['ls-files', '-z']).split('\0').filter(Boolean));
  const { expected, ...metadata } = task;
  const row = {
    ...metadata,
    argv: project.argv,
    workloadSha256: project.driver,
    stdoutSha256: checkWorkload(project, task),
    samples: [],
    summary: {},
  };
  report.results.push(row);
  for (let round = 1; round <= rounds; round++) {
    for (const mode of (i + round) % 2 ? [...modes].reverse() : modes) {
      // Rotate V3 through all three positions. Cold always precedes warm.
      const order = ['v4-cold', 'v4-warm'];
      order.splice((i + round - 1) % 3, 0, 'v3');
      const home = join(store, mode + '-' + round);
      for (const kind of order) {
        const legacy = kind === 'v3';
        const result = sample({
          version: mode,
          task,
          project,
          home,
          round,
          tracked,
          scanner: legacy ? v3 : v4,
          generation: legacy ? 'v3' : 'v4',
        });

        if (result.failed || !result.output || !result.planOk) process.exitCode = 1;
        if (!legacy && result.index?.cache !== kind.slice(3)) {
          result.cacheMismatch = true;
          process.exitCode = 1;
        }
        row.samples.push({ kind, ...result });
        console.log(
          new Date().toISOString(),
          task.id,
          round,
          mode,
          kind,
          result.ms + 'ms',
          result.failed ?? (result.output ? 'ok' : 'mismatch'),
          result.index?.cache ?? '-',
          result.focus?.rule ?? '-',
        );
        save();
      }
      row.summary[mode] = Object.fromEntries(
        series.map((kind) => [kind, summary(row.samples, mode, kind)]),
      );
    }
  }
  git(project.root, ['diff', '--quiet', '--no-ext-diff', 'HEAD', '--']);
  save();
}
if (JSON.stringify(report.meta.builds) !== JSON.stringify(builds()))
  throw Error('A scanner changed during the experiment. Start a fresh run.');
report.completed = new Date().toISOString();
save();
for (const mode of modes) {
  for (const kind of series) {
    const entries = report.results.map((row) => row.summary[mode][kind]);
    const medians = entries.map((e) => e.medianMs).filter((v) => v != null);
    console.log(
      mode,
      kind,
      'median project ms',
      median(medians),
      'complete',
      medians.length,
      'named in every round',
      entries.filter((e) => e.named === rounds).length,
    );
  }
}
console.log(output);
