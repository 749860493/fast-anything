// Lossless repacking of static PNG files: only the zlib stream held by IDAT is rewritten. Every
// other byte and the filtered scanlines stay as they were, and anything doubtful is left alone.
import { constants, crc32, deflateSync, inflateSync } from 'node:zlib';

const MAX_FILE = 16 * 1024 * 1024;
const MAX_SCANLINES = 64 * 1024 * 1024;
const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

// Channels and legal bit depths of each colour type.
const COLOURS: Record<number, [number, number[]]> = {
  0: [1, [1, 2, 4, 8, 16]],
  2: [3, [8, 16]],
  3: [1, [1, 2, 4, 8]],
  4: [2, [8, 16]],
  6: [4, [8, 16]],
};

const names = (list: string) => new Set(list.split(' '));
// Registered chunks that must precede PLTE, those that must precede IDAT, and the single ones.
const BEFORE_PLTE = names('cHRM cICP cLLI gAMA iCCP mDCV sBIT sRGB');
const BEFORE_IDAT = names(
  'bKGD cHRM cICP cLLI gAMA hIST iCCP mDCV oFFs pCAL pHYs sBIT sCAL sPLT sRGB sTER tRNS',
);
const ONCE = names(
  'bKGD cHRM cICP cLLI eXIf gAMA hIST iCCP mDCV oFFs pCAL pHYs sBIT sCAL sRGB sTER tIME tRNS',
);
// Registered chunks named "unsafe to copy": they describe the pixels, not their compression. Any
// other chunk so named is refused, which covers APNG (acTL, fcTL, fdAT), signatures (dSIG,
// caBX), offsets into IDAT (iDOT) and unknown extensions.
const KNOWN_UNSAFE = names(
  'bKGD cHRM cICP cLLI gAMA hIST iCCP mDCV pCAL sBIT sCAL sPLT sRGB sTER tIME tRNS',
);

interface Header {
  depth: number;
  colour: number;
  row: number; // bytes in one scanline, filter byte included
  size: number;
}

interface Png {
  head: Buffer; // signature and every chunk before the first IDAT
  stream: Buffer; // joined IDAT data
  tail: Buffer; // every chunk after the last IDAT
  scanlines: Buffer;
}

function header(data: Buffer): Header | undefined {
  if (data.length !== 13) return;
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const depth = data.readUInt8(8);
  const colour = data.readUInt8(9);
  const format = COLOURS[colour];
  if (!format?.[1].includes(depth)) return;
  // Compression method, filter method and interlace must be: deflate, adaptive, none.
  if (data.readUIntBE(10, 3) !== 0) return;
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) return;
  const row = 1 + Math.ceil((width * format[0] * depth) / 8);
  if (row * height > MAX_SCANLINES) return;
  return { depth, colour, row, size: row * height };
}

function transparencyFits(colour: number, length: number, palette: number): boolean {
  if (colour === 3) return length >= 1 && length <= palette;
  return (colour === 0 && length === 2) || (colour === 2 && length === 6);
}

function inflate(stream: Buffer, size: number): Buffer | undefined {
  try {
    const result = inflateSync(stream, { info: true, maxOutputLength: size }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    // zlib stops at the end of the first stream and silently ignores whatever follows.
    if (result.engine.bytesWritten !== stream.length || result.buffer.length !== size) return;
    return result.buffer;
  } catch {
    return;
  }
}

function parse(src: Buffer): Png | undefined {
  if (src.length > MAX_FILE || !src.subarray(0, 8).equals(SIGNATURE)) return;
  let image: Header | undefined;
  let palette = 0;
  let first = 0; // offset of the first IDAT
  let last = 0; // offset just past the latest IDAT
  let ended = false;
  const seen = new Set<string>();
  const data: Buffer[] = [];
  let chunks = 0;

  for (let at = 8, next = 8; at < src.length; at = next) {
    if (ended || src.length - at < 12 || ++chunks > 16384) return;
    const length = src.readUInt32BE(at);
    if (length > src.length - at - 12) return;
    next = at + 12 + length;
    const type = src.toString('latin1', at + 4, at + 8);
    // Four ASCII letters, of which the reserved third one must be upper case.
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) return;
    if (crc32(src.subarray(at + 4, next - 4)) !== src.readUInt32BE(next - 4)) return;
    const body = src.subarray(at + 8, next - 4);

    if (!image) {
      if (type !== 'IHDR' || !(image = header(body))) return;
    } else if (type === 'IDAT') {
      if ((first && last !== at) || (image.colour === 3 && !palette)) return;
      first ||= at;
      last = next;
      data.push(body);
    } else if (type === 'PLTE') {
      const entries = length / 3;
      const limit = image.colour === 3 ? 1 << image.depth : 256;
      if (first || palette || image.colour === 0 || image.colour === 4) return;
      if (seen.has('bKGD') || seen.has('hIST') || seen.has('tRNS')) return;
      if (!Number.isInteger(entries) || entries < 1 || entries > limit) return;
      palette = entries;
    } else if (type === 'IEND') {
      if (length || !first) return;
      ended = true;
    } else {
      if (/^[A-Z]/.test(type)) return; // an unknown or repeated critical chunk
      if (/[A-Z]$/.test(type) && !KNOWN_UNSAFE.has(type)) return;
      if (ONCE.has(type) && seen.has(type)) return;
      if ((BEFORE_PLTE.has(type) && palette) || (BEFORE_IDAT.has(type) && first)) return;
      if (type === 'hIST' && (!palette || length !== palette * 2)) return;
      if (type === 'tRNS' && !transparencyFits(image.colour, length, palette)) return;
    }
    seen.add(type);
  }

  if (!image || !ended) return;
  const stream = Buffer.concat(data);
  const scanlines = inflate(stream, image.size);
  if (!scanlines) return;
  for (let at = 0; at < image.size; at += image.row) if (scanlines.readUInt8(at) > 4) return;
  return { head: src.subarray(0, first), stream, tail: src.subarray(last), scanlines };
}

function idat(data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write('IDAT', 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), data.length + 8);
  return out;
}

/** True when both are supported PNGs that differ only in how the same scanlines are compressed. */
export function samePngPayload(original: Buffer, trial: Buffer): boolean {
  const a = parse(original);
  const b = parse(trial);
  if (!a || !b) return false;
  return a.head.equals(b.head) && a.tail.equals(b.tail) && a.scanlines.equals(b.scanlines);
}

/** A strictly smaller equivalent of `src`, or undefined when there is none to offer. */
export function shrinkPng(src: Buffer): Buffer | undefined {
  const png = parse(src);
  if (!png) return;
  // Starting from the original stream means that joining split chunks can be a gain by itself.
  let best = png.stream;
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_RLE]) {
    const packed = deflateSync(png.scanlines, { level: 9, memLevel: 9, strategy });
    if (packed.length < best.length) best = packed;
  }
  const out = Buffer.concat([png.head, idat(best), png.tail]);
  return out.length < src.length && samePngPayload(src, out) ? out : undefined;
}
