// Read and validate a completed report. Print Markdown with no local paths.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { dir, hash, command } from './checkout.mjs';
import { median, summarize, versions } from './measure.mjs';
const load = (path) => JSON.parse(readFileSync(path, 'utf8'));
const report = load(process.argv[2]);
const tasks = load(join(dir, 'revisions.json'));
const { meta, results } = report;
assert.equal(report.schema, 1);
assert.ok(report.completed);
assert.deepEqual(
  results.map((r) => r.id),
  meta.projects,
);
for (const row of results) {
  const task = tasks.find((t) => t.id === row.id);
  assert.equal(row.repo, task.repo);
  assert.equal(row.hash, task.hash);
  assert.deepEqual(row.argv, command(task));
  const file = join(dir, 'drivers', row.id + (row.lang === 'py' ? '.py' : '.mjs'));
  assert.equal(
    hash(readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trimEnd() + '\n'),
    row.workloadSha256,
  );
  assert.equal(hash(task.expected), row.stdoutSha256);
  assert.deepEqual(row.summary, summarize(row.samples));
  if (meta.coordinatorSha256)
    for (const sample of row.samples) {
      if (!sample.output || sample.version === 'v1') continue;
      assert.equal(sample.stdoutChecks?.profile, true);
      if (sample.version === 'quick') assert.equal(sample.stdoutChecks.census, undefined);
      if (sample.stdoutChecks.census !== undefined) assert.equal(sample.stdoutChecks.census, true);
    }
  for (const version of versions) {
    const rounds = row.samples.filter((s) => s.version === version).map((s) => s.round);
    assert.deepEqual(
      rounds,
      Array.from({ length: meta.rounds }, (_, i) => i + 1),
    );
  }
}
function named(row, version) {
  const names = new Map();
  for (const sample of row.samples) {
    if (sample.version !== version || !sample.output || !sample.top) continue;
    const name = sample.top.name;
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  return (
    [...names]
      .map(
        ([name, n]) =>
          '`' +
          name.replaceAll('`', '').replaceAll('|', '\\|') +
          '`' +
          (n === meta.rounds ? '' : ' (' + n + ')'),
      )
      .join(', ') || '—'
  );
}
const total = (key) => results.reduce((n, x) => n + x[key], 0);
const samples = results.flatMap((row) => row.samples);
const seconds = (ms) => (ms === null ? '—' : (ms / 1000).toFixed(2));
const link = (row) => '[' + row.repo + '](https://github.com/' + row.repo + '/tree/' + row.hash + ')';
const summary = versions.map((key, i) => {
  const all = results.filter((row) => row.summary[key].attributed === meta.rounds);
  const hits = results.reduce((n, row) => n + row.summary[key].attributed, 0);
  const valid = results.reduce((n, row) => n + row.summary[key].outputs, 0);
  const med = median(results.map((row) => row.summary[key].medianMs).filter(Number.isFinite));
  return (
    '| ' +
    ['V1 scan', 'V3 full', 'V3 quick'][i] +
    ' | ' +
    valid +
    '/' +
    results.length * meta.rounds +
    ' | ' +
    all.length +
    '/' +
    results.length +
    ' | ' +
    hits +
    '/' +
    results.length * meta.rounds +
    ' | ' +
    seconds(med) +
    ' s |'
  );
});
const comparable = results.filter(
  (row) => row.summary.quick.outputs === meta.rounds && row.summary.full.outputs === meta.rounds,
);
const faster = comparable.filter((row) => row.summary.quick.medianMs < row.summary.full.medianMs);
const ratio = median(comparable.map((row) => row.summary.full.medianMs / row.summary.quick.medianMs));
const available = results.filter((row) =>
  row.samples.some((s) => s.version === 'full' && s.output && s.focus?.automatic),
);
const lines = [
  '# Real repository scans on Windows x64',
  '',
  'We ran the same workload in separate checkouts of each pinned revision. These ' +
    samples.length +
    ' measurements compare what the profilers can locate and how long a scan takes. Application speedups are measured separately in [the optimization benchmarks](benchmarks.md).',
  '',
  total('files').toLocaleString('en-US') +
    ' tracked files across ' +
    results.length +
    ' projects. Each scanner ran ' +
    meta.rounds +
    ' times per project. The run order rotated each round.',
  '',
  '| Scanner | Output matched | Named function every round | Scans with a name | Median scan time |',
  '|---|---:|---:|---:|---:|',
  ...summary,
  '',
  'The last column is the median of the per-project medians. ' +
    (ratio
      ? 'V3 quick had lower median latency in ' +
        faster.length +
        ' of ' +
        comparable.length +
        ' projects. The median full-to-quick time ratio was ' +
        ratio.toFixed(2) +
        '×.'
      : ''),
  '',
  '## Source attribution',
  '',
  'Each cell lists the top named function by sampled self time among the first ten tracked project rows after sorting each public response. We exclude the added driver, runtime, dependencies, anonymous frames and unresolved V3 symbols. Counts in parentheses show how many rounds selected that name. A dash means no named match qualified. This metric describes coverage. It cannot determine the best edit.',
  '',
  '| Revision | V1 scan | V3 full | V3 quick |',
  '|---|---|---|---|',
  ...results.map(
    (row) =>
      '| ' + link(row) + ' ' + row.ref + ' | ' + versions.map((key) => named(row, key)).join(' | ') + ' |',
  ),
  '',
  'In at least one full scan, the first same-language plan offered a built-in edit in ' +
    available.length +
    ' of ' +
    results.length +
    ' projects' +
    (available.length ? ' (' + available.map((r) => r.id).join(', ') + ')' : '') +
    '. Other source changes need a person or coding agent. A proposal still has to pass verification. See the [separate Vue trials](validation.md) for automatic and custom changes.',
  '',
  '## Scan latency',
  '',
  'Values are elapsed seconds for the CLI to return JSON. Compilation of Fast Anything, cloning the public repository, checking plain output and asking for a plan are outside the timer. The V3 clock includes a private snapshot, baseline run and profiling. Full scans also index the project and may count calls in another run. Quick scans map observed files and omit the extra argument census. V1 uses its own scan pipeline.',
  '',
  '| Project | Workload | V1 | V3 full | V3 quick |',
  '|---|---|---:|---:|---:|',
  ...results.map(
    (row) =>
      '| ' +
      row.id +
      ' | ' +
      row.workload +
      ' | ' +
      versions.map((key) => seconds(row.summary[key].medianMs)).join(' | ') +
      ' |',
  ),
  '',
  'Measurements were taken on one ' +
    meta.cpu +
    ' workstation with Node ' +
    meta.node +
    ', tsx ' +
    meta.loader +
    ' and ' +
    meta.python +
    '. Background activity affected timings. Compare the raw rounds before generalizing.',
  '',
  'The TypeScript workloads use `node --import tsx` against the original source. JavaScript runs directly in Node. Python imports the checked-out library. These exercises cover selected operations from each project. For example, the VS Code measurement scores source paths with its search implementation, without launching the desktop application.',
  '',
  '## Reproduce',
  '',
  'Build Fast Anything from source with `npm ci` and `npm run build`. Use a separate checkout of [V1 v1.8.2](https://github.com/EL4CTEO/fast-anything/tree/27cb75353acedd90265336cb78297d2052f60275) built with `cargo build --release --locked`. The following command downloads the public checkouts into a dedicated local directory and runs their code. Use trusted sources.',
  '',
  '```powershell',
  'npm run benchmark:repos -- --v1 C:\\tools\\v1\\fast-anything.exe --rounds ' + meta.rounds,
  'node scripts/qa/corpus/summary.mjs target/qa/repositories/comparison.json',
  '```',
  '',
  'Append project IDs such as `zod marked vscode` to the first command for a smaller set. The runner compares each clean output with a pinned expectation, then checks the V1 app log and the outputs of the V3 clean, profiled and counting runs. A mismatch or failed scan is retained and makes the command fail. Pinned expectations use trimmed stdout. V3 also checks each observed phase against the exact bytes printed in its clean run. Matching outputs alone cannot prove semantic equivalence.',
  '',
  '[Raw rounds, source revisions, executable hashes and workload checksums](benchmarks/repositories-windows-x64.json)',
  '',
];
process.stdout.write(lines.join('\n'));
