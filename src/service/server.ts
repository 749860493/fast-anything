import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { stopTree } from '../process-tree.js';
import { host, type Scenario } from './config.js';

const windows = process.platform === 'win32';

async function choosePort() {
  const socket = createServer();
  socket.listen({ host, port: 0, exclusive: true });
  await once(socket, 'listening');
  const address = socket.address();
  socket.close();
  await once(socket, 'close');
  if (!address || typeof address === 'string') throw new Error('No local service port available.');
  return address.port;
}

type ProbeEnv = { FAST_LEAK_DIR?: string; PYTHONPATH?: string };

function launch(
  root: string,
  start: string[],
  port: number,
  temp: string,
  detached: boolean,
  probe?: ProbeEnv,
) {
  let [file, ...args] = start.map((arg) =>
    arg.replaceAll('{port}', String(port)).replaceAll('{host}', host),
  );
  // npm.cmd is a shell shim. Invoke npm's JavaScript entry directly so
  // user-supplied arguments stay separate without going through cmd.exe.
  if (windows && /^npm(?:\.cmd)?$/i.test(file!)) {
    const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!existsSync(npm))
      throw new Error('npm was not found next to Node. Use the server executable directly.');
    file = process.execPath;
    args.unshift(npm);
  }
  const env = { ...process.env };
  // Windows treats environment names case-insensitively and Node sends the first spelling.
  for (const key of Object.keys(env)) {
    if (
      /^(HOST|PORT|FAST_SERVICE_TMP|FAST_LEAK_DIR)$/i.test(key) ||
      (probe?.PYTHONPATH && /^PYTHONPATH$/i.test(key))
    )
      delete env[key];
  }
  Object.assign(env, probe, { HOST: host, PORT: String(port), FAST_SERVICE_TMP: temp });
  try {
    return spawn(file!, args, { cwd: root, detached, windowsHide: true, stdio: 'ignore', env });
  } catch {
    throw new Error('Could not launch the service. Check the start command.');
  }
}

export async function withServer<T>(
  root: string,
  config: Scenario,
  signal: AbortSignal | undefined,
  supervised: boolean,
  exercise: (port: number, signal: AbortSignal, pid: number) => Promise<T>,
  probe?: ProbeEnv,
): Promise<T> {
  const control = new AbortController();
  const cancel = () => control.abort(new Error('Operation cancelled.'));
  if (signal?.aborted) cancel();
  control.signal.throwIfAborted();
  const port = await choosePort();
  const temp = await mkdtemp(join(tmpdir(), 'fast-service-'));
  const timer = setTimeout(
    () => control.abort(new Error('Service scenario timed out after ' + config.timeoutMs + ' ms.')),
    config.timeoutMs,
  );
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (signal?.aborted) cancel();
    control.signal.throwIfAborted();
    const detached = !windows && !supervised;
    const child = launch(root, config.start, port, temp, detached, probe);
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.on('error', () =>
      control.abort(new Error('Could not run the service. Check the start command.')),
    );
    child.once('exit', (code) => {
      const status = code === null ? '' : ' (exit ' + code + ')';
      control.abort(
        new Error('Service exited early' + status + '. Check the server and its HOST and PORT settings.'),
      );
    });
    try {
      if (!child.pid) throw new Error('Could not run the service. Check the start command.');
      const value = await exercise(port, control.signal, child.pid);
      control.signal.throwIfAborted();
      return value;
    } catch (error) {
      control.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      await stopTree(child, closed, detached);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    await rm(temp, { force: true, recursive: true, maxRetries: 5, retryDelay: 80 });
  }
}
