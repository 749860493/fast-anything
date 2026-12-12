// Manual Windows benchmark. Run only on trusted revisions in a dedicated directory.
import {
  readdirSync,
  readFileSync,
  mkdirSync,
  existsSync,
  writeFileSync,
  renameSync,
  realpathSync,
} from 'node:fs';
import { cpus, release } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { dir, repo, git, stage, execute, hash } from './checkout.mjs';
import { checkWorkload, sample, summarize, versions } from './measure.mjs';

const { values: flags, positionals: ids } = parseArgs({
  allowPositionals: true,
  options: {
    lab: { type: 'string' },
    v1: { type: 'string' },
    rounds: { type: 'string', default: '3' },
    name: { type: 'string', default: 'comparison' },
    resume: { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (flags.help) {
  console.log(
    'npm run benchmark:repos -- --v1 PATH [--rounds 3] [--lab DIR] [--name RUN] [--resume] [zod vscode ...]',
  );
  process.exit(0);
}
if (process.platform !== 'win32' || process.arch !== 'x64')
  throw Error('This benchmark records Windows x64 only.');
const rounds = Number(flags.rounds);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw Error('Use 1 to 10 rounds.');
if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(flags.name)) throw Error('Invalid run name.');
if (!flags.v1) throw Error('Pass --v1 with the path to the v1.8.2 executable.');
const v1 = resolve(flags.v1);
const old = execute(v1, ['--version'], repo);
if (!old.ok || old.out.trim() !== 'fast-anything 1.8.2')
  throw Error('Expected the Fast Anything 1.8.2 CLI.');
const revisions = JSON.parse(readFileSync(join(dir, 'revisions.json'), 'utf8'));
if (ids.some((id) => !revisions.some((t) => t.id === id)))
  throw Error('Unknown project. See scripts/qa/corpus/revisions.json.');
const selected = revisions.filter((t) => !ids.length || ids.includes(t.id));
const base = resolve(flags.lab ?? join(repo, 'target', 'qa', 'repositories'));
mkdirSync(base, { recursive: true });
const lab = realpathSync(base);
const output = join(lab, flags.name + '.json');
const home = join(lab, 'store', flags.name);
function coordinatorDigest() {
  const dist = join(repo, 'dist');
  const files = readdirSync(dist, { recursive: true })
    .filter((file) => file.endsWith('.js'))
    .sort();
  return hash(
    JSON.stringify(files.map((file) => [file.replaceAll('\\', '/'), hash(readFileSync(join(dist, file)))])),
  );
}
const meta = {
  platform: process.platform,
  arch: process.arch,
  os: release(),
  cpu: cpus()[0]?.model.trim(),
  node: process.version,
  python: execute('python', ['--version'], lab).out.trim(),
  git: git(lab, ['--version']),
  loader: JSON.parse(readFileSync(join(repo, 'node_modules', 'tsx', 'package.json'), 'utf8')).version,
  v1: old.out.trim(),
  v3: execute(process.execPath, [join(repo, 'dist', 'cli.js'), '--version'], lab).out.trim(),
  coordinatorSha256: coordinatorDigest(),
  workerSha256: hash(readFileSync(join(repo, 'bin', 'fa-worker.exe'))),
  v1Sha256: hash(readFileSync(v1)),
  rounds,
  projects: selected.map((t) => t.id),
};
if (!meta.v3) throw Error('Run npm run build first.');
if (existsSync(output) && !flags.resume)
  throw Error('Report exists. Give this run a new --name or --resume it.');
const report = existsSync(output)
  ? JSON.parse(readFileSync(output, 'utf8'))
  : { schema: 1, started: new Date().toISOString(), meta, results: [] };
if (JSON.stringify(report.meta) !== JSON.stringify(meta))
  throw Error('The saved benchmark is from a different build or environment.');
const save = () => {
  writeFileSync(output + '.tmp', JSON.stringify(report, null, 2) + '\n');
  renameSync(output + '.tmp', output);
};
for (const task of selected) {
  console.log(new Date().toISOString(), task.repo, task.ref);
  const full = stage(lab, task);
  const legacy = stage(lab, task, 'v1');
  const tracked = new Set(git(full.root, ['ls-files', '-z']).split('\0').filter(Boolean));
  const digest = checkWorkload(full, task);
  if (checkWorkload(legacy, task) !== digest || full.driver !== legacy.driver)
    throw Error('Workload mismatch.');
  let row = report.results.find((r) => r.id === task.id);
  if (!row) {
    const { expected, ...publicData } = task;
    row = {
      ...publicData,
      argv: full.argv,
      workloadSha256: full.driver,
      stdoutSha256: digest,
      samples: [],
    };
    report.results.push(row);
  }
  if (row.workloadSha256 !== full.driver || row.stdoutSha256 !== digest || row.hash !== task.hash)
    throw Error('Input changed for ' + task.id);
  for (let n = 0; n < rounds; n++) {
    const order = [...versions.slice(n % 3), ...versions.slice(0, n % 3)];
    for (const version of order) {
      if (row.samples.some((s) => s.version === version && s.round === n + 1)) continue;
      const project = version === 'v1' ? legacy : full;
      const observed = sample({ version, project, task, v1, home, tracked, round: n + 1 });
      row.samples.push(observed);
      row.summary = summarize(row.samples);
      console.log(
        ' ',
        n + 1,
        version,
        observed.ms,
        'ms',
        observed.failed ?? (observed.output ? 'ok' : 'mismatch'),
        observed.top?.name ?? '—',
      );
      save();
    }
  }
  for (const copy of [legacy, full]) git(copy.root, ['diff', '--quiet', '--no-ext-diff', 'HEAD', '--']);
}
if (
  meta.coordinatorSha256 !== coordinatorDigest() ||
  meta.workerSha256 !== hash(readFileSync(join(repo, 'bin', 'fa-worker.exe'))) ||
  meta.v1Sha256 !== hash(readFileSync(v1))
)
  throw Error('A scanner changed during measurement. Run a fresh comparison.');
report.completed = new Date().toISOString();
save();
for (const version of versions) {
  const entries = report.results.map((row) => row.summary[version]);
  const count = entries.filter((item) => item.attributed === rounds).length;
  console.log(version, count + '/' + entries.length, 'with a named source function in every run');
  if (entries.some((item) => item.outputs !== rounds)) process.exitCode = 1;
}
console.log(output);
