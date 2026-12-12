import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
  realpathSync,
  lstatSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
export const dir = fileURLToPath(new URL('.', import.meta.url));
export const repo = resolve(dir, '../../..');
export const hash = (b) => createHash('sha256').update(b).digest('hex');
export const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  TZ: 'UTC',
  NODE_ENV: 'production',
  PYTHONHASHSEED: '0',
  PYTHONUTF8: '1',
  PYTHONDONTWRITEBYTECODE: '1',
  TSX_DISABLE_CACHE: '1',
  NO_COLOR: '1',
  CI: '1',
};
delete env.PYTHONPATH;
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
export function execute(bin, argv, cwd, extra = {}, timeout = 180000) {
  const t = performance.now();
  const x = spawnSync(bin, argv, {
    cwd,
    env: { ...env, ...extra },
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  const elapsed = Math.round(performance.now() - t);
  return {
    elapsed,
    ok: x.status === 0,
    code: x.status,
    out: x.stdout ?? '',
    error: x.error?.message ?? x.stderr ?? '',
  };
}
export function git(cwd, args) {
  const r = execute(
    'git',
    [
      '-c',
      'core.longpaths=true',
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.symlinks=false',
      '-c',
      'core.hooksPath=NUL',
      '-c',
      'credential.helper=',
      ...args,
    ],
    cwd,
    {},
    600000,
  );
  if (!r.ok) throw Error('Git failed ' + r.error.slice(-300));
  return r.out.trim();
}
export const command = (task) =>
  task.lang === 'py'
    ? ['python', 'fa-workload.py']
    : ['node', ...(task.lang === 'ts' ? ['--import', 'tsx'] : []), 'fa-workload.mjs'];
export const target = (lab, task, version) => join(lab, version === 'v1' ? 'v1-projects' : 'r', task.id);
export function stage(lab, task, version = 'v3') {
  const root = target(lab, task, version);
  if (!existsSync(join(root, '.git'))) {
    mkdirSync(dirname(root), { recursive: true });
    if (version === 'v1') {
      git(lab, ['clone', '--shared', '-q', target(lab, task, 'v3'), root]);
    } else {
      git(lab, [
        'clone',
        '--no-tags',
        '--depth',
        '1',
        '-q',
        '--single-branch',
        '--branch',
        task.ref,
        'https://github.com/' + task.repo + '.git',
        root,
      ]);
    }
  }
  if (git(root, ['rev-parse', 'HEAD']) !== task.hash) throw Error('Unexpected revision of ' + task.id);
  git(root, ['diff', '--quiet', '--no-ext-diff', 'HEAD', '--']);
  if (git(root, ['ls-files', '-z']).split('\0').filter(Boolean).length !== task.files)
    throw Error('Tracked file count changed for ' + task.id);
  const ext = task.lang === 'py' ? '.py' : '.mjs';
  const driver =
    readFileSync(join(dir, 'drivers', task.id + ext), 'utf8')
      .replace(/\r\n/g, '\n')
      .trimEnd() + '\n';
  const argv = command(task);
  const config =
    '[[workload]]\nname = "benchmark"\nrun = ' +
    JSON.stringify(argv) +
    '\ntimeout = "90s"\n[proof]\nruns = 7\nfuzz = 8\nplanted_bugs = 3\n[capture]\nlimit = 24\n';
  for (const [name, bytes] of [
    ['fa-workload' + ext, driver],
    ['fast.toml', config],
  ]) {
    const filename = join(root, name);
    if (existsSync(filename)) {
      if (!lstatSync(filename).isFile() || readFileSync(filename, 'utf8') !== bytes)
        throw Error('Driver or config does not match in ' + task.id + ' (' + name + ')');
    } else writeFileSync(filename, bytes, { flag: 'wx' });
  }
  if (task.lang === 'ts') {
    const loader = join(root, 'node_modules', 'tsx');
    mkdirSync(dirname(loader), { recursive: true });
    const source = join(repo, 'node_modules', 'tsx');
    if (!existsSync(loader)) symlinkSync(source, loader, 'junction');
    if (realpathSync(loader) !== realpathSync(source)) throw Error('Unexpected TS loader for ' + task.id);
  }
  return { root, argv, driver: hash(driver) };
}
