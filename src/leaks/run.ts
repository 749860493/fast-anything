import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { Progress } from '../model.js';
import { stopTree } from '../process-tree.js';
import { atomic } from '../system.js';
import { Client } from '../service/http.js';
import type { Scenario } from '../service/config.js';
import { withResident, type Counter } from './resident.js';
import { withServer } from '../service/server.js';
import { checkpoint, checkFailure, isPython, resultSignature, type LeakJob } from './job.js';
import type { Checkpoint } from './analysis.js';
import { nodeProbe } from './node.js';
import { pythonProbe } from './python.js';

async function runFunction(
  job: Extract<LeakJob, { mode: 'function' }>,
  tree: string,
  dir: string,
  script: string,
  signal: AbortSignal,
) {
  atomic(join(dir, 'job.json'), JSON.stringify(job.target));
  signal.throwIfAborted();
  const detached = process.platform !== 'win32';
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^FAST_LEAK_DIR$/i.test(key)) delete env[key];
  env.FAST_LEAK_DIR = dir;
  const args = job.runtime === 'node' ? ['--expose-gc', script] : [script];
  const child = spawn(job.runner, args, { env, detached, stdio: 'ignore', windowsHide: true, cwd: tree });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let failed = false;
  child.once('error', () => {
    failed = true;
  });
  const { promise: aborted, resolve: stop } = Promise.withResolvers<void>();
  const cancel = () => stop();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    await Promise.race([closed, aborted]);
    signal.throwIfAborted();
    checkFailure(dir);
    if (failed || child.exitCode !== 0)
      throw new Error('Memory probe exited early. Check the runtime, dependencies and function.');
    const samples = Array.from({ length: 11 }, (_, seq) => checkpoint(dir, tree, seq));
    return { samples, signature: resultSignature(dir, job.target.inputs.length) };
  } finally {
    signal.removeEventListener('abort', cancel);
    await stopTree(child, closed, detached);
  }
}

type Result = { samples: Checkpoint[]; signature: string; counter?: Counter };

async function managedCheckpoint(dir: string, tree: string, seq: number, local: AbortSignal) {
  // A fresh pathname avoids replacing a request while Windows still
  // has the previous poll's file open for reading.
  atomic(join(dir, 'request-' + seq + '.json'), JSON.stringify({ seq, final: seq === 10 }));
  const until = performance.now() + 8000;
  while (!existsSync(join(dir, 'reply-' + seq + '.json'))) {
    checkFailure(dir);
    if (performance.now() > until)
      throw new Error(
        'No checkpoint from the service. Start a single Node or Python server without workers or auto-reload.',
      );
    await wait(25, undefined, { signal: local });
  }
  checkFailure(dir);
  return checkpoint(dir, tree, seq);
}

async function exerciseService(
  config: Scenario,
  port: number,
  local: AbortSignal,
  read: (seq: number) => Promise<Checkpoint>,
  progress: Progress,
  resident: boolean,
) {
  const client = new Client(port, config);
  const signatures: string[] = [];
  const samples: Checkpoint[] = [];
  // A checkpoint is requested only after every lane and HTTP response has settled.
  const phase = async (rounds: number) => {
    let next = 0;
    const failure = new AbortController();
    const active = AbortSignal.any([local, failure.signal]);
    const lane = async () => {
      while (next < rounds && !active.aborted) {
        next++;
        for (const [index] of config.requests.entries()) {
          active.throwIfAborted();
          const { signature } = await client.measure(index, active);
          signatures[index] ??= signature;
          if (signature !== signatures[index])
            throw new Error('Service response changed between batches. Use a deterministic scenario.');
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(rounds, config.concurrency) }, () =>
        lane().catch((e) => {
          failure.abort(e);
        }),
      ),
    );
    active.throwIfAborted();
  };
  try {
    await client.ready(local);
    if (config.warmup) await phase(config.warmup);
    for (let seq = 0; seq <= 10; seq++) {
      progress(
        seq
          ? (resident ? 'Checking process memory' : 'Checking retained memory') +
              ' · batch ' +
              seq +
              ' / 10'
          : 'Warming up the local service',
      );
      await phase(config.iterations);
      await wait(60, undefined, { signal: local });
      const sample = await read(seq);
      if (resident && sample.bytes - (samples[0]?.bytes ?? sample.bytes) > 256 * 1024 * 1024)
        throw new Error('Service process memory grew by more than 256 MiB. Reduce the batch size.');
      samples.push(sample);
    }
    return { samples, signature: signatures.join('.') };
  } finally {
    client.agent.destroy();
  }
}

export async function runProbe(
  job: LeakJob,
  state: string,
  tree: string,
  signal: AbortSignal,
  progress: Progress,
): Promise<Result> {
  if (job.mode === 'service' && job.runtime === 'resident') {
    const src = join(tree, 'src');
    let env;
    if (isPython(job.runner)) {
      if (tree.includes(delimiter))
        throw new Error('Use a project copy path without a Python search path separator.');
      const dirs = lstatSync(src, { throwIfNoEntry: false })?.isDirectory() ? [src, tree] : [tree];
      env = { PYTHONPATH: [...dirs, process.env.PYTHONPATH].filter(Boolean).join(delimiter) };
    }
    return withServer(
      tree,
      job.scenario,
      signal,
      false,
      (port, local, pid) =>
        withResident(pid, local, (active, read) =>
          exerciseService(job.scenario, port, active, read, progress, true),
        ),
      env,
    );
  }
  const dir = await mkdtemp(join(state, 'probe-'));
  try {
    const node = job.runtime === 'node';
    const script = join(dir, node ? 'probe.cjs' : 'probe.py');
    atomic(script, node ? nodeProbe : pythonProbe);
    if (job.mode === 'function') return await runFunction(job, tree, dir, script, signal);
    const flags = node ? ['--expose-gc', '--require', script] : [script];
    const config = { ...job.scenario, start: [job.runner, ...flags, ...job.scenario.start.slice(1)] };
    return await withServer(
      tree,
      config,
      signal,
      false,
      (port, local) =>
        exerciseService(
          config,
          port,
          local,
          (seq) => managedCheckpoint(dir, tree, seq, local),
          progress,
          false,
        ),
      { FAST_LEAK_DIR: dir },
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
