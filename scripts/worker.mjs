import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const profile = process.argv.includes('--debug') ? 'debug' : 'release';
execFileSync(
  'cargo',
  [
    'build',
    '--locked',
    '-p',
    'fa-worker',
    '-p',
    'fa-profiles',
    '--bins',
    ...(profile === 'release' ? ['--release'] : []),
  ],
  { stdio: 'inherit' },
);
mkdirSync('bin', { recursive: true });
for (const stem of ['fa-worker', 'fa-profiler']) {
  const file = stem + (process.platform === 'win32' ? '.exe' : '');
  const src = join(process.env.CARGO_TARGET_DIR ?? 'target', profile, file),
    out = join('bin', file),
    temp = out + '.' + process.pid + '.tmp';
  copyFileSync(src, temp);
  try {
    renameSync(temp, out);
  } finally {
    rmSync(temp, { force: true });
  }
}
