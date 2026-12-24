import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execute, hash, repo } from './checkout.mjs';

export const versions = ['v1', 'full', 'quick'];
const driver = /^fa-workload\.(?:mjs|py)$/;
const synthetic = /^(?:[<(]|$)/;
const digits = (n) => Math.round(n * 10000) / 10000;
export function attribution(version, data, tracked) {
  // Compare the public scan response only. Both scanners rank differently.
  // Sort their returned project rows by self time before taking the first ten.
  const rows =
    version === 'v1'
      ? data.hotspots.map((h) => ({
          file: h.file.replaceAll('\\', '/'),
          line: h.line,
          name: h.id?.split('.').at(-1),
          self: h.tottime,
          share: h.self_share,
          known: true,
        }))
      : data.scan.hot.map((h) => ({ ...h.symbol, self: h.self, share: h.share, known: h.known }));
  const top = rows
    .filter((row) => row.self > 0 && tracked.has(row.file) && !driver.test(row.file))
    .sort((a, b) => b.self - a.self)
    .slice(0, 10)
    .find((row) => row.known && row.name && !synthetic.test(row.name) && row.line > 0);
  return top ? { file: top.file, line: top.line, name: top.name, selfShare: digits(top.share) } : null;
}
export function median(list) {
  const values = list.toSorted((a, b) => a - b),
    mid = Math.floor(values.length / 2);
  if (!values.length) return null;
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}
export function summarize(samples) {
  return Object.fromEntries(
    versions.map((key) => {
      const rows = samples.filter((x) => x.version === key);
      const ok = rows.filter((x) => !x.failed);
      const valid = ok.filter((x) => x.output);
      return [
        key,
        {
          samples: rows.length,
          completed: ok.length,
          outputs: valid.length,
          attributed: valid.filter((x) => x.top).length,
          medianMs: median(valid.map((x) => x.ms)),
        },
      ];
    }),
  );
}
const read = (file) => readFileSync(file, 'utf8').trim();
export function checkWorkload(project, task) {
  const [bin, ...args] = project.argv;
  const r = execute(bin, args, project.root);
  if (!r.ok || r.out.trim() !== task.expected)
    throw Error('Clean workload failed for ' + task.id + ' · ' + r.error.slice(-300));
  return hash(r.out.trim());
}
function validate(version, root, home, data, expected, generation) {
  if (version === 'v1') {
    const path = join(root, '.fast', 'app.log');
    return resolve(data.app_output) === resolve(path) && read(path) === expected;
  }
  if (!/^[a-z0-9-]+$/.test(data.session)) throw Error('Missing session');
  const current = join(home, generation, hash(root).slice(0, 16), data.session, '.fast', 'runs');
  const runs = readdirSync(current);
  if (runs.length !== 1) throw Error('Unexpected runs in private session');
  const work = join(current, runs[0]);
  const stages = readdirSync(work).filter((name) => /^(clean-\d+|profile|census)$/.test(name));
  return (
    stages.includes('clean-1') &&
    stages.includes('profile') &&
    data.scan.stdoutChecks?.profile === true &&
    (stages.includes('census')
      ? data.scan.stdoutChecks.census === true
      : data.scan.stdoutChecks.census === undefined) &&
    stages.every((name) => read(join(work, name, 'stdout.txt')) === expected)
  );
}
export function sample({
  version,
  project,
  task,
  v1,
  home,
  tracked,
  round,
  scanner = repo,
  generation = 'v4',
}) {
  const { root, argv } = project;
  const legacy = version === 'v1';
  const cli = join(scanner, 'dist', 'cli.js');
  const args = [
    ...(legacy ? [] : [cli]),
    'scan',
    '--json',
    ...(version === 'quick' ? ['--quick'] : []),
    '--',
    ...argv,
  ];
  const extra = { FAST_ANYTHING_HOME: home };
  const r = execute(legacy ? v1 : process.execPath, args, root, extra, 600000);
  const base = { round, version, ms: r.elapsed };
  if (!r.ok) {
    console.error(task.id, version, 'scan failed', (r.error || r.out).slice(-360));
    return { ...base, failed: r.code === null ? 'timeout-or-start' : 'scan-exit-' + r.code };
  }
  try {
    const data = JSON.parse(r.out);
    const output = validate(version, root, home, data, task.expected, generation);
    const top = attribution(version, data, tracked);
    if (legacy) return { ...base, output, top };
    if (!!data.scan.quick !== (version === 'quick')) throw Error('Incorrect scan mode');
    const plan = execute(
      process.execPath,
      [cli, 'plan', '--native', '--json', '--session', data.session],
      root,
      extra,
    );
    const chosen = plan.ok ? JSON.parse(plan.out).plan : undefined;
    const strategy = chosen?.choices[0];
    const focus =
      chosen && tracked.has(chosen.focus.file)
        ? {
            ...chosen.focus,
            strategy: strategy?.strategy,
            automatic: !!strategy?.rewrite,
            rule: strategy?.rewrite?.id,
          }
        : null;
    const rules = [
      ...new Set(
        data.scan.hot
          .filter((h) => tracked.has(h.symbol.file))
          .flatMap((h) => (h.rewrites ?? []).map((r) => r.id)),
      ),
    ].sort();
    return {
      ...base,
      output,
      stdoutChecks: data.scan.stdoutChecks,
      top,
      focus,
      indexed: data.scan.files,
      phases: data.scan.phases,
      index: data.scan.index,
      planOk: plan.ok,
      rules,
    };
  } catch (e) {
    console.error(task.id, version, e.message.slice(0, 220));
    return { ...base, failed: 'unreadable-evidence' };
  }
}
