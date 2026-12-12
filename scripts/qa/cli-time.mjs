// Compare release and working CLI against exactly the same saved session.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
const [previous, project, session, count = '7'] = process.argv.slice(2);
if (!previous || !project || !session)
  throw new Error('Provide previous dist/cli.js, project, session and optionally sample count');
const bins = [resolve(previous), resolve('dist/cli.js')];
const base = ['--cwd', resolve(project), '--session', session, '--json'];
for (const args of [
  ['--version'],
  ['status', ...base],
  ['plan', '--native', ...base],
  ['plan', '--auto', ...base],
]) {
  const timing = (bin) => {
    const start = performance.now();
    const p = spawnSync(process.execPath, [bin, ...args], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 45000,
    });
    const ms = performance.now() - start;
    if (p.status !== 0) throw new Error(bin + ' ' + (p.stdout + p.stderr).slice(-600));
    if (args[0] !== '--version' && JSON.parse(p.stdout).session !== session)
      throw new Error('Unexpected session');
    return Math.round(ms);
  };
  for (const bin of bins) timing(bin);
  const samples = [[], []];
  for (let i = 0; i < Number(count); i++)
    for (const ix of i % 2 ? [1, 0] : [0, 1]) samples[ix].push(timing(bins[ix]));
  const medians = samples.map((xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]);
  console.log(JSON.stringify({ args: args.slice(0, args[0] === 'plan' ? 2 : 1), samples, medians }));
}
