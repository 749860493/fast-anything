import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  chmodSync,
  existsSync,
  readFileSync,
  mkdirSync,
  renameSync,
  statSync,
  lstatSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, isAbsolute } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { stopTree } from './process-tree.js';
import type { Progress } from './model.js';
const exe = (stem: string) => stem + (process.platform === 'win32' ? '.exe' : '');
export const platformPackage = '@el4cteo/fast-anything-' + process.platform + '-' + process.arch;
// A source checkout builds the worker into bin/. An installed release takes it from the
// package for this platform, which npm selects as an optional dependency.
function locate() {
  const local = fileURLToPath(new URL('../bin/' + exe('fa-worker'), import.meta.url));
  if (existsSync(local)) return local;
  try {
    return createRequire(import.meta.url).resolve(platformPackage + '/bin/' + exe('fa-worker'));
  } catch {
    return local;
  }
}
export const bin = locate();
let executable = process.platform === 'win32';
// Some archives lose the execute bit. Restore it once for the worker and its profiler.
export function readyWorker() {
  if (executable) return;
  executable = true;
  for (const stem of ['fa-worker', 'fa-profiler']) {
    try {
      chmodSync(join(dirname(bin), stem), 0o755);
    } catch {
      // A read-only installation reports EACCES from spawn instead.
    }
  }
}
export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const nonce = () => randomBytes(5).toString('hex');
export function atomic(path: string, data: string | Buffer, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + nonce() + '.tmp';
  writeFileSync(tmp, data, { mode, flag: 'wx' });
  renameSync(tmp, path);
}
export const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'));
export const clean = (str: string) =>
  str.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
export const errorText = (e: unknown) => clean(e instanceof Error ? e.message : String(e));
const toolName = /^[A-Za-z0-9_][A-Za-z0-9_+.-]*$/;
const winExts = ['.com', '.exe', '.bat', '.cmd'];
export const toolVersionArgs = (name: string) =>
  name === 'go' || name === 'zig'
    ? ['version']
    : name === 'lua'
      ? ['-v']
      : name === 'kotlinc'
        ? ['-version']
        : ['--version'];
const envVal = (env: NodeJS.ProcessEnv, key: string) =>
  env[key] ?? Object.entries(env).find(([k, v]) => k.toLowerCase() === key.toLowerCase() && v)?.[1];
function resolveWindowsTool(name: string, env: NodeJS.ProcessEnv): string | null {
  const split = (s = '') => s.split(';').flatMap((x) => ((x = x.trim().replace(/^"|"$/g, '')) ? [x] : []));
  const pe = split(envVal(env, 'PATHEXT')).map((e) => e.toLowerCase());
  const exts = winExts.some((e) => name.toLowerCase().endsWith(e))
    ? ['']
    : [...new Set([...pe.filter((e) => winExts.includes(e)), ...winExts])];
  // A relative PATH entry such as "." would point into the project being measured.
  for (const dir of split(envVal(env, 'PATH')).filter((d) => isAbsolute(d)))
    for (const ext of exts) {
      const file = join(dir, name + ext);
      try {
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
      } catch {
        // Store aliases (python.exe in WindowsApps) cannot be stat'ed, only lstat'ed.
        try {
          if (lstatSync(file).isSymbolicLink()) return file;
        } catch {}
      }
    }
  return null;
}
const programs = new Map<string, string>();
// Windows looks in the current folder before PATH, so a git.exe committed to a project would run.
// Start outside programs by their full path from PATH instead.
export function programPath(name: string) {
  if (process.platform !== 'win32' || /[\\/]/.test(name)) return name;
  const key = name + '\0' + envVal(process.env, 'PATH');
  let found = programs.get(key);
  if (!found) {
    const resolved = resolveWindowsTool(name, process.env);
    if (!resolved) throw new Error('Cannot find ' + name + ' on PATH.');
    programs.set(key, (found = resolved));
  }
  return found;
}
export function probeTool(
  name: string,
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; spawn?: typeof spawnSync },
): string | null {
  if (!toolName.test(name) || name.includes('..') || name.endsWith('.')) return null;
  const args = toolVersionArgs(name);
  const env = options?.env ?? process.env;
  const run = options?.spawn ?? spawnSync;
  const opts = {
    encoding: 'utf8' as const,
    timeout: 4500,
    windowsHide: true,
    ...(options?.env ? { env } : {}),
  };
  const resolved =
    (options?.platform ?? process.platform) === 'win32' ? resolveWindowsTool(name, env) : null;
  let p;
  if (resolved && /\.(cmd|bat)$/i.test(extname(resolved))) {
    if (/[%"\r\n\0]/.test(resolved)) return null;
    const cs = envVal(env, 'ComSpec');
    const cmd = cs && /^(?:.*[\\/])?cmd(?:\.exe)?$/i.test(cs) ? cs : 'cmd.exe';
    p = run(cmd, ['/d', '/v:off', '/s', '/c', `""${resolved}" ${args.join(' ')}"`], {
      ...opts,
      windowsVerbatimArguments: true,
    });
  } else if (!resolved && (options?.platform ?? process.platform) === 'win32') return null;
  else p = run(resolved ?? name, args, opts);
  if (p.error || p.status !== 0) return null;
  const line = (s?: string | Buffer | null) => clean(String(s ?? '').split('\n')[0] ?? '').trim();
  return line(p.stdout) || line(p.stderr) || 'available';
}
export function tools(full = false) {
  const found: Record<string, string | null> = { node: process.version };
  for (const name of [
    'git',
    'python',
    'python3',
    'rustc',
    'cargo',
    'clang++',
    'g++',
    'zig',
    'go',
    ...(full
      ? [
          'ruby',
          'java',
          'javac',
          'php',
          'pwsh',
          'swift',
          'dotnet',
          'Rscript',
          'nvcc',
          'clang',
          'lua',
          'julia',
          'deno',
          'bun',
        ]
      : []),
  ]) {
    found[name] = probeTool(name);
  }
  return found;
}
export function worker<T>(request: object, onProgress: Progress, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!existsSync(bin))
    throw new Error(
      'Missing native worker for ' +
        process.platform +
        '-' +
        process.arch +
        '. Reinstall without --omit=optional so npm adds ' +
        platformPackage +
        ', or run npm run build in a source checkout.',
    );
  readyWorker();
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    // A parent node:test process sets a private output protocol. Project
    // tests are independent runs and need their own readable summary.
    for (const key of Object.keys(env)) if (/^NODE_TEST_CONTEXT$/i.test(key)) delete env[key];
    // A Git hook can set these to paths in the user's original working tree.
    // Commands in a private copy should always resolve their own repository.
    for (const name of Object.keys(env))
      if (
        /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|PREFIX|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG.*|QUARANTINE_PATH)$/i.test(
          name,
        )
      )
        delete env[name];
    if ('state' in request && typeof request.state === 'string') {
      // npm rotates timestamped debug logs even on successful runs. Keep the
      // global log directory untouched and compare real application writes.
      const logs = join(request.state, 'npm-logs');
      mkdirSync(logs, { recursive: true });
      for (const k of Object.keys(env))
        if (/^npm_config_(logs_dir|logs_max|update_notifier)$/i.test(k)) delete env[k];
      Object.assign(env, {
        npm_config_logs_dir: logs,
        npm_config_logs_max: '0',
        npm_config_update_notifier: 'false',
      });
    }
    const child = spawn(bin, ['--supervised'], { windowsHide: true, stdio: 'pipe', env });
    const cancel = () => {
      if (!child.stdin.destroyed) child.stdin.end();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let data = '',
      tail = '';
    const lines = createInterface({ input: child.stderr });
    lines.on('line', (line) => {
      try {
        onProgress(clean(JSON.parse(line).step));
      } catch {
        tail = (tail + '\n' + line).slice(-1800);
      }
    });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      data += chunk;
    });
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      signal?.removeEventListener('abort', cancel);
      if (signal?.aborted) return reject(new Error('Operation cancelled.'));
      try {
        const response = JSON.parse(data);
        if (code !== 0 || response.error) reject(new Error(response.error ?? tail));
        else resolve(response as T);
      } catch {
        reject(new Error('Worker exited (' + code + '). ' + tail));
      }
    });
    child.stdin.write(JSON.stringify(request) + '\n');
  });
}
export function launchEditor(
  program: string,
  cwd: string,
  brief: string,
  logs: string,
  advice = false,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  // External editor selected explicitly by the CLI user. No shell for arbitrary input.
  const [exe, ...args] =
    program === 'codex'
      ? ['codex', 'exec', '--sandbox', advice ? 'read-only' : 'workspace-write', '-']
      : program === 'claude'
        ? ['claude', '-p', '--allowedTools', advice ? 'Read,Glob,Grep' : 'Read,Edit,Write,Glob,Grep']
        : [program];
  const shim = process.platform === 'win32' && ['codex', 'claude'].includes(program);
  return new Promise((resolve, reject) => {
    const child = spawn(shim ? 'cmd.exe' : exe!, shim ? ['/d', '/c', program, ...args] : args, {
      cwd,
      // cmd.exe would otherwise run a codex.cmd or claude.cmd found in the project.
      ...(shim ? { env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } } : {}),
      windowsHide: true,
      stdio: 'pipe',
      detached: process.platform !== 'win32',
    });
    const closed = new Promise<void>((done) => child.once('close', () => done()));
    // The program may be a shell shim. Cancelling just the shim leaves a
    // live editor modifying the checkout after the session lock is released.
    let stopping: Promise<void> | undefined;
    const stop = () => {
      stopping ??= stopTree(child, closed, process.platform !== 'win32').catch(reject);
    };
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 900000);
    timer.unref();
    let log = '',
      output = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      output = (output + d).slice(-20000);
    });
    for (const s of [child.stdout, child.stderr])
      s.on('data', (d) => {
        log = (log + d).slice(-250000);
      });
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      try {
        atomic(join(logs, 'editor.log'), log);
      } catch (error) {
        reject(error);
        return;
      }
      if (signal?.aborted) return reject(new Error('Operation cancelled.'));
      if (stopping) return reject(new Error('Editor timed out.'));
      if (code === 0) resolve(output);
      else reject(new Error('Editor failed (' + code + '). See ' + join(logs, 'editor.log')));
    });
    child.stdin.end(brief);
  });
}
