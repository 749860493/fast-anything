// Heavy synchronous codecs run off the main thread. The thread has no project
// inputs other than a bounded byte array and the requested lossless codec.
import { parentPort } from 'node:worker_threads';
import { shrinkPng } from './png.js';
import { shrinkZip } from './zip.js';

parentPort?.on('message', ({ kind, bytes }: { kind: 'png' | 'zip'; bytes: Uint8Array }) => {
  const original = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const output = kind === 'png' ? shrinkPng(original) : shrinkZip(original);
  parentPort!.postMessage(output);
});
