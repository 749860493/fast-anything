import { execFile, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const windows = process.platform === 'win32';

export async function stopTree(child: ChildProcess, closed: Promise<void>, detached: boolean) {
  const pid = child.pid;
  if (!pid) return;
  const alive = () => child.exitCode === null && child.signalCode === null;
  if (detached) {
    // Standalone runs own a Unix process group, including any ordinary worker children.
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
  } else if (windows && alive()) {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    try {
      await promisify(execFile)(taskkill, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      if (alive()) child.kill('SIGKILL');
    }
  } else if (alive()) {
    // Under the native verifier, leave descendants in its supervised process group.
    child.kill('SIGKILL');
  }
  await Promise.race([closed, delay(3000, undefined, { ref: false })]);
  if (alive()) {
    child.unref();
    throw new Error('Could not stop the local process tree.');
  }
}
