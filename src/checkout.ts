import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import type { Progress, Session } from './model.js';
import { Vault } from './workspace.js';

// File indexing and Git can block for seconds in large working trees. Keep the
// CLI event loop free to repaint, forward MCP progress and honor cancellation.
type Snapshot = Awaited<ReturnType<Vault['snapshot']>>;
type Request = {
  root: string;
  temporaryStore?: string;
  reserved?: string;
  clone?: { session: Pick<Session, 'id' | 'commit' | 'modules'>; dest: string };
};
if (!isMainThread && workerData?.type === 'checkout') {
  const request: Request = workerData.request;
  const vault = new Vault(request.root, request.temporaryStore);
  const result = request.clone
    ? vault.clone(request.clone.session, request.clone.dest)
    : await vault.snapshot((message) => parentPort!.postMessage({ message }), request.reserved);
  parentPort!.postMessage({ result });
}

function run(request: Request, progress: Progress, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<Snapshot | undefined>((resolve, reject) => {
    const worker = new Worker(new URL('./checkout.js', import.meta.url), {
      workerData: { type: 'checkout', request },
      execArgv: [],
    });
    let complete = false;
    const stop = () => {
      void worker.terminate();
    };
    signal?.addEventListener('abort', stop, { once: true });
    worker.on('message', (data) => {
      if ('message' in data) progress(data.message);
      else {
        complete = true;
        if (!signal?.aborted) resolve(data.result);
      }
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new Error('Operation cancelled.'));
      else if (code !== 0 || !complete) reject(new Error('The private checkout could not be created.'));
    });
  });
}
export async function snapshot(vault: Vault, progress: Progress, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const reserved = vault.reserve();
  try {
    return (await run(
      { root: vault.root, temporaryStore: vault.temporaryStore, reserved },
      progress,
      signal,
    ))!;
  } catch (error) {
    await vault.discardPending(reserved);
    throw error;
  }
}
export async function copy(
  vault: Vault,
  s: Pick<Session, 'id' | 'commit' | 'modules'>,
  dest: string,
  progress: Progress,
  signal?: AbortSignal,
) {
  const { id, commit, modules } = s;
  await run(
    {
      root: vault.root,
      temporaryStore: vault.temporaryStore,
      clone: { session: { id, commit, modules }, dest },
    },
    progress,
    signal,
  );
}
