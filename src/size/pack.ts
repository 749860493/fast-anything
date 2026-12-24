import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  createBrotliCompress,
  createBrotliDecompress,
  createGzip,
  createGunzip,
  constants,
} from 'node:zlib';
import { Worker } from 'node:worker_threads';
import type { Options } from '../model.js';
import { hash } from '../system.js';
import { safe } from '../workspace.js';
import { repackGzip } from './gzip.js';
import { digest, type Entry } from './inventory.js';

const web = /^\.(?:html?|js|mjs|cjs|css|json|map|svg|txt|xml|wasm|webmanifest|csv|md)$/i;
const protectedPath =
  /(?:^|\/)(?:[^/]+\.(?:app|apk|ipa|framework|bundle|appex|xpc)|_CodeSignature|META-INF|_xmlsignatures)(?:\/|$)/i;
export type Codec = 'png' | 'zip' | 'repack-gzip' | 'brotli' | 'gzip';
export function codec(e: Entry, delivery?: Options['delivery']): Codec | undefined {
  const ext = extname(e.file).toLowerCase();
  if (!e.bytes || protectedPath.test(e.file)) return;
  if (delivery) return web.test(ext) ? delivery : undefined;
  if (e.links > 1n) return;
  if (ext === '.png' && e.bytes <= 16 * 1024 ** 2) return 'png';
  if (ext === '.zip' && e.bytes <= 64 * 1024 ** 2) return 'zip';
  if ((ext === '.gz' || ext === '.tgz') && e.bytes <= 4 * 1024 ** 3) return 'repack-gzip';
}

// One bounded queue. No fan-out by asset count or core count.
export class Encoder {
  private thread?: Worker;
  async close() {
    await this.thread?.terminate();
    this.thread = undefined;
  }
  async shrink(kind: 'png' | 'zip', bytes: Buffer, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // A caller may use --input-type or a custom loader for its own entrypoint.
    // Only the built-in codecs belong in this worker.
    const thread = (this.thread ??= new Worker(new URL('./encode.js', import.meta.url), { execArgv: [] }));
    return new Promise<Buffer | undefined>((resolve, reject) => {
      function release() {
        signal?.removeEventListener('abort', cancel);
        thread.off('message', finish);
        thread.off('error', fail);
        thread.off('exit', exit);
      }
      const finish = (b?: Uint8Array) => {
        release();
        resolve(b && Buffer.from(b.buffer, b.byteOffset, b.byteLength));
      };
      const fail = (e: unknown) => {
        release();
        reject(e);
      };
      const cancel = () => fail(signal?.reason);
      const exit = () => fail(new Error('The compression worker stopped.'));
      thread.once('message', finish);
      thread.once('error', fail);
      thread.once('exit', exit);
      signal?.addEventListener('abort', cancel, { once: true });
      thread.postMessage({ kind, bytes });
    });
  }
}

async function sidecar(
  entry: Entry,
  out: string,
  kind: 'brotli' | 'gzip',
  sourceSha: string,
  signal?: AbortSignal,
) {
  const brotli = kind === 'brotli';
  const compressor = brotli
    ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })
    : createGzip({ level: 9 });
  await pipeline(
    createReadStream(entry.path),
    compressor,
    createWriteStream(out, { flags: 'wx', mode: 0o600 }),
    { signal },
  );
  const proof = createHash('sha256');
  let size = 0;
  await pipeline(
    createReadStream(out),
    brotli ? createBrotliDecompress() : createGunzip(),
    async function (stream) {
      for await (const part of stream) {
        size += part.length;
        if (size > entry.bytes) throw new Error('Decoded asset length changed.');
        proof.update(part);
      }
    },
    { signal },
  );
  if (size !== entry.bytes || proof.digest('hex') !== sourceSha)
    throw new Error('The decoded asset differed from its source.');
}

// Never let a concurrent rebuild turn a previously small candidate into an
// unbounded read. The opened file must be the one that was inventoried.
async function boundedRead(entry: Entry, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = await open(entry.path, 'r');
  try {
    const current = await file.stat({ bigint: true });
    if (
      !current.isFile() ||
      [current.dev, current.ino, current.mtimeNs, current.ctimeNs, current.size].join('/') !== entry.stamp
    )
      throw new Error('Build changed while reading.');
    const bytes = Buffer.allocUnsafe(entry.bytes);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(1024 ** 2, bytes.length - offset),
        offset,
      );
      if (!bytesRead) throw new Error('Build changed while reading.');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export async function packAsset(
  encoder: Encoder,
  kind: Codec,
  entry: Entry,
  dir: string,
  signal?: AbortSignal,
) {
  const file = entry.file;
  const relative = file + (kind === 'brotli' ? '.br' : kind === 'gzip' ? '.gz' : '');
  const output = safe(dir, relative);
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  let original: string, encoded: string;
  if (kind === 'zip' || kind === 'png') {
    const bytes = await boundedRead(entry, signal);
    const data = await encoder.shrink(kind, bytes, signal);
    if (!data) return;
    original = hash(bytes);
    await writeFile(output, data, { flag: 'wx', mode: 0o600, signal });
    encoded = await digest(output, signal);
    if (encoded !== hash(data)) throw new Error('Stored bytes differ from the verified copy.');
  } else {
    original = await digest(entry.path, signal);
    if (kind === 'repack-gzip') {
      if (!(await repackGzip(entry.path, output, signal))) return;
    } else await sidecar(entry, output, kind, original, signal);
    encoded = await digest(output, signal);
  }
  const after = (await stat(output)).size;
  if (after >= entry.bytes) {
    await unlink(output);
    return;
  }
  return {
    file,
    output: relative,
    codec: kind,
    before: entry.bytes,
    after,
    sourceSha256: original,
    outputSha256: encoded,
  };
}
export type Change = NonNullable<Awaited<ReturnType<typeof packAsset>>> & { transferBefore?: number };
