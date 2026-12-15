import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmodSync, existsSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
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
function ready() {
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
export function toolVersionArgs(name: string): string[] {
  if (name === 'go' || name === 'zig') return ['version'];
  if (name === 'lua') return ['-v'];
  if (name === 'kotlinc') return ['-version'];
  return ['--version'];
}
export function probeTool(name: string): string | null {
  const p = spawnSync(name, toolVersionArgs(name), {
    encoding: 'utf8',
    timeout: 4500,
    windowsHide: true,
  });
  return p.status === 0 ? clean((p.stdout || p.stderr).split('\n')[0] ?? '').trim() || 'available' : null;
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
  ready();
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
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
      windowsHide: true,
      stdio: 'pipe',
      timeout: 900000,
      signal,
    });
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
      atomic(join(logs, 'editor.log'), log);
      if (code === 0) resolve(output);
      else reject(new Error('Editor failed (' + code + '). See ' + join(logs, 'editor.log')));
    });
    child.stdin.end(brief);
  });
}
