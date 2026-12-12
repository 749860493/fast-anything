// Reproducible, sequential benchmarks. Retain all verdicts, including inconclusive ones.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Engine } from '../../dist/engine.js';
import { symbolId, version } from '../../dist/meta.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '9' },
    out: { type: 'string' },
    zod: { type: 'string' },
    'zod-session': { type: 'string' },
  },
});
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 3 || runs > 100) throw new Error('Choose 3–100 runs per side.');
if (values['zod-session'] && !values.zod) throw new Error('Supply --zod PATH with --zod-session ID.');
const directory = join(root, 'target', 'benchmarks');
mkdirSync(directory, { recursive: true });
const work = mkdtempSync(join(directory, 'run-'));
const output = resolve(values.out ?? join(work, 'results.json'));
if (existsSync(output)) throw new Error('Choose a new results filename.');
const summary = {
  version,
  date: new Date().toISOString().slice(0, 10),
  platform: platform(),
  arch: arch(),
  osRelease: release(),
  cpu: cpus()[0]?.model?.trim(),
  node: process.version,
  units: 'seconds',
  results: [],
};
async function bench(example, dir, opts, session) {
  const engine = new Engine(dir);
  console.log('Measuring', example);
  const view = session ? await engine.execute('status', { session }) : await engine.execute('go', opts);
  const a = view.attempts.find((a) => a.id === view.winner) ?? view.attempts.at(-1);
  if (!a?.result?.timing)
    throw new Error('Incomplete timing on ' + example + '. ' + (a?.result?.reason ?? 'No candidate.'));
  const targets = [a.focus, ...(a.additional ?? []).map((h) => h.focus)].map(symbolId);
  if (
    example.startsWith('zod-') &&
    (!targets.includes('src/v4/core/util.ts::getEnumValues') || view.scan.command !== 'node bench.mjs')
  )
    throw new Error('Expected the Zod numeric enum benchmark.');
  const { timing: t } = a.result;
  const pick = (result) => ({ status: result.status, reason: result.reason, timing: result.timing });
  const result = {
    example,
    targets,
    level: view.scan.level,
    workload: view.scan.command,
    sourceHash: a.patch,
    checks: a.result.checks,
    replay: a.result.replay,
    ...pick(a.result),
    previous: a.previous?.map((row) => pick(row.result)),
  };
  summary.results.push(result);
  console.log(
    result.status,
    t.samples.base.length + ' runs per side',
    Math.round(t.before * 1000) + ' ms → ' + Math.round(t.after * 1000) + ' ms',
    t.speedup.toFixed(2) + '×',
  );
}
if (values.zod) {
  const dir = resolve(values.zod);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (pkg.name !== 'zod' || !pkg.private || !existsSync(join(dir, 'check-edges.mjs')))
    throw new Error('Run scripts/qa/zod.mjs with a new folder for the dedicated fixture.');
  await bench('zod-' + pkg.version, dir, { mode: 'native', runs, limit: 1 }, values['zod-session']);
}
for (const example of ['ts-invoices', 'typescript', 'python']) {
  const dir = join(work, example);
  cpSync(join(root, 'examples', example), dir, {
    recursive: true,
    filter: (f) => !/(?:^|[\\/])(?:node_modules|\.git|__pycache__)(?:[\\/]|$)/.test(f),
  });
  await bench(example, dir, { mode: 'native', runs, limit: 1, bundle: example === 'ts-invoices' });
}
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
console.log('Saved', output);
