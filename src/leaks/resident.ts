import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { bin, readyWorker } from '../system.js';
import type { Checkpoint } from './analysis.js';

const reading = z.strictObject({
  bytes: z.number().int().positive(),
  counter: z.enum(['private', 'rss']),
});
export type Counter = z.infer<typeof reading>['counter'];

// Keep one worker per service so all readings refer to the same process.
// Each request is serialized after a batch and must receive one valid reply.
export async function withResident<T>(
  pid: number,
  signal: AbortSignal,
  exercise: (active: AbortSignal, read: (seq: number) => Promise<Checkpoint>) => Promise<T>,
): Promise<T & { counter: Counter }> {
  signal.throwIfAborted();
  readyWorker();
  const worker = spawn(bin, ['--resident', String(pid)], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const reader = createInterface({ input: worker.stdout, crlfDelay: Infinity });
  const failure = new AbortController();
  const active = AbortSignal.any([signal, failure.signal]);
  const unavailable = new Error(
    'Current service memory is unavailable. Check OS support, worker version and permission to inspect the server process.',
  );
  const fail = () => failure.abort(unavailable);
  worker.on('error', fail);
  worker.stdin.on('error', fail);
  reader.on('error', fail);
  reader.once('close', fail);
  const closed = new Promise<void>((resolve) =>
    worker.once('close', () => {
      fail();
      resolve();
    }),
  );
  let counter: Counter | undefined;
  const read = async (seq: number): Promise<Checkpoint> => {
    active.throwIfAborted();
    const timeout = AbortSignal.any([active, AbortSignal.timeout(8000)]);
    const reply = once(reader, 'line', { signal: timeout });
    worker.stdin.write('sample\n');
    try {
      const [line] = await reply;
      const data = reading.parse(JSON.parse(line));
      counter ??= data.counter;
      if (counter !== data.counter) throw unavailable;
      return { seq, bytes: data.bytes, rss: counter === 'rss' ? data.bytes : null, sites: [] };
    } catch {
      active.throwIfAborted();
      throw unavailable;
    }
  };
  try {
    const result = await exercise(active, read);
    active.throwIfAborted();
    if (!counter) throw unavailable;
    return { ...result, counter };
  } catch (error) {
    active.throwIfAborted();
    throw error;
  } finally {
    worker.stdin.end();
    await Promise.race([closed, wait(1000, undefined, { ref: false })]);
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    reader.close();
  }
}
