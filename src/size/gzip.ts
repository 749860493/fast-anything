// Lossless recompression of a single-member gzip file (.gz, .tgz). Header and footer are copied
// byte for byte; only the deflate body is rewritten, as a stream, and the result is read back.
import { createHash } from 'node:crypto';
import { lstat, open, rm, type FileHandle } from 'node:fs/promises';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw, createInflateRaw } from 'node:zlib';

const LIMIT = 0xffff_ffff; // inflated bytes: the most the footer can count without wrapping
const MAX_HEADER = 64 * 1024;
const CHUNK = 64 * 1024;
const FHCRC = 0x02;
const FNAME = 0x08;
const FCOMMENT = 0x10;
// FEXTRA and the reserved bits. No extra subfield is taken to be safe: BGZF and dictzip, for
// instance, record compressed sizes there.
const REFUSED_FLAGS = 0xe4;

// Our own refusal, and what zlib and the streams report for a damaged body or one that stops early.
const REFUSALS = new Set([
  'UNSUPPORTED_GZIP',
  'Z_DATA_ERROR',
  'Z_BUF_ERROR',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_DESTROYED',
]);

interface Member {
  header: Buffer;
  footer: Buffer;
  /** Offset of the footer, where the deflate body must end. */
  end: number;
}

function unsupported(): Error {
  return Object.assign(new Error('unsupported gzip'), { code: 'UNSUPPORTED_GZIP' });
}

function need(ok: boolean): asserts ok {
  if (!ok) throw unsupported();
}

/** Turns a refusal into false. An abort or a file system failure is thrown. */
function refusal(error: unknown, signal?: AbortSignal): false {
  signal?.throwIfAborted();
  if (REFUSALS.has((error as NodeJS.ErrnoException).code ?? '')) return false;
  throw error;
}

async function regular<T>(path: string, use: (file: FileHandle) => Promise<T>): Promise<T> {
  // lstat first: links are refused, and opening a pipe or a device could hang.
  need((await lstat(path)).isFile());
  const file = await open(path, 'r');
  try {
    return await use(file);
  } finally {
    await file.close();
  }
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  for (let at = 0; at < length;) {
    const { bytesRead } = await file.read(bytes, at, length - at, position + at);
    need(bytesRead > 0);
    at += bytesRead;
  }
  return bytes;
}

async function readMember(file: FileHandle): Promise<Member> {
  const { size } = await file.stat();
  const head = await readAt(file, 0, Math.min(size, MAX_HEADER));
  // Magic number, then deflate as the method.
  need(head.length >= 10 && head.readUIntBE(0, 3) === 0x1f8b08);
  const flags = head.readUInt8(3);
  need((flags & REFUSED_FLAGS) === 0);
  let at = 10;
  for (const flag of [FNAME, FCOMMENT]) {
    if (!(flags & flag)) continue;
    const zero = head.indexOf(0, at);
    need(zero >= 0);
    at = zero + 1;
  }
  if (flags & FHCRC) {
    need(at + 2 <= head.length);
    need(head.readUInt16LE(at) === (crc32(head.subarray(0, at)) & 0xffff));
    at += 2;
  }
  const end = size - 8;
  need(end > at);
  return { header: head.subarray(0, at), footer: await readAt(file, end, 8), end };
}

async function* body(file: FileHandle, { header, end }: Member): AsyncGenerator<Buffer> {
  for (let at = header.length; at < end; at += CHUNK) {
    yield await readAt(file, at, Math.min(CHUNK, end - at));
  }
}

/** Inflates the body into `stages`, bounded, requiring it to end exactly at the footer. */
async function unpack(
  file: FileHandle,
  member: Member,
  stages: [Writable] | [Transform, Writable],
  signal?: AbortSignal,
): Promise<void> {
  const inflate = createInflateRaw();
  let total = 0;
  const bounded = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > LIMIT) done(unsupported());
      else done(null, chunk);
    },
  });
  const raw = Readable.from(body(file, member));
  if (stages.length === 1) await pipeline(raw, inflate, bounded, stages[0], { signal });
  else await pipeline(raw, inflate, bounded, stages[0], stages[1], { signal });
  // zlib stops at the end of the first stream and ignores whatever follows it.
  need(inflate.bytesWritten === member.end - member.header.length);
}

/** Reads a whole member and checks its content against its own footer. */
function inspect(path: string, signal?: AbortSignal) {
  return regular(path, async (file) => {
    const member = await readMember(file);
    const hash = createHash('sha256');
    let crc = 0;
    let size = 0;
    const measure = new Writable({
      write(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        crc = crc32(chunk, crc);
        size += chunk.length;
        done();
      },
    });
    await unpack(file, member, [measure], signal);
    need(member.footer.readUInt32LE(0) === crc && member.footer.readUInt32LE(4) === size);
    return { ...member, size, digest: hash.digest() };
  });
}

/** True when both are sound single members with the same header, footer and content. */
export async function sameGzipPayload(
  source: string,
  output: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    const before = await inspect(source, signal);
    const after = await inspect(output, signal);
    signal?.throwIfAborted();
    return (
      before.size === after.size &&
      before.digest.equals(after.digest) &&
      before.header.equals(after.header) &&
      before.footer.equals(after.footer)
    );
  } catch (error) {
    return refusal(error, signal);
  }
}

/**
 * Writes a strictly smaller, verified copy of `source` to `output`. False, leaving nothing behind,
 * if the input is unsupported or damaged, nothing is gained, or `output` already exists.
 */
export async function repackGzip(source: string, output: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    return await regular(source, async (input) => {
      const member = await readMember(input);
      // 'wx' refuses anything already at the path, the source itself included.
      const out = await open(output, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return undefined;
        throw error;
      });
      if (!out) return false;
      let keep = false;
      try {
        await out.writeFile(member.header);
        let written = member.header.length;
        const save = new Writable({
          write(chunk: Buffer, _encoding, done) {
            written += chunk.length;
            // From the original size on there is nothing to gain, so nothing more is written.
            if (written >= member.end) done();
            else out.writeFile(chunk).then(() => done(), done);
          },
        });
        const deflate = createDeflateRaw({ level: 9, memLevel: 9 });
        await unpack(input, member, [deflate, save], signal);
        if (written >= member.end) return false;
        await out.writeFile(member.footer);
        await out.close();
        keep = await sameGzipPayload(source, output, signal);
        return keep;
      } finally {
        await out.close();
        if (!keep) await rm(output, { force: true });
      }
    });
  } catch (error) {
    return refusal(error, signal);
  }
}
