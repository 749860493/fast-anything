import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

// Lossless recompression of small, classic, unsigned ZIP archives, entirely in memory.
// The reader accepts a narrow subset of the format and fails closed on everything else.

const MIB = 1024 * 1024;
const MAX_ARCHIVE = 64 * MIB;
const MAX_FILE = 16 * MIB;
const MAX_TOTAL = 128 * MIB;
const MAX_ENTRIES = 10_000; // exclusive
const MAX_NAME = 1024;
const MAX_DEPTH = 64;

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = Buffer.from('PK\x05\x06', 'latin1');
const ZIP64_LOCATOR = 0x07064b50;
const UTF8 = 0x800;
const DEFLATE_HINTS = 0x6;
const STORED = 0;
const DEFLATED = 8;

// Timestamp and owner fields only. Others may rename an entry, resize it, link it or sign it.
const EXTRAS = new Set([0x000a, 0x5455, 0x5855, 0x7855, 0x7875]);
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i;
const SIGNING =
  /(^|\/)(meta-inf|_codesignature|_xmlsignatures|digital-signature|coderesources|appxsignature\.p7x|appxblockmap\.xml)(\/|$)|\.(sig|asc|p7s|p7m|p7x|minisig|sigstore|sigstore\.json)\/?$/i;

interface Entry {
  name: string;
  /** Local header, name and extra field. */
  local: Buffer;
  /** Central record, name, extra field and comment. */
  central: Buffer;
  method: number;
  data: Buffer;
  size: number;
  crc: number;
}

interface Archive {
  entries: Entry[];
  /** End of central directory record and archive comment. */
  end: Buffer;
}

function need(ok: boolean): asserts ok {
  if (!ok) throw new Error('unsupported zip');
}

/** Inflates one entry, requiring the exact length and CRC and no unused input. */
function expand({ method, data, size, crc }: Entry): Buffer {
  let out = data;
  if (method === DEFLATED) {
    const result = inflateRawSync(data, {
      info: true,
      maxOutputLength: Math.max(size, 1),
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    need(result.engine.bytesWritten === data.length);
    out = result.buffer;
  }
  need(out.length === size && crc32(out) === crc);
  return out;
}

function safeName(bytes: Buffer, flags: number): string {
  need(bytes.length <= MAX_NAME);
  const name = bytes.toString('utf8');
  need(Buffer.from(name, 'utf8').equals(bytes));
  // Without the UTF-8 flag, high bytes mean different characters to different readers.
  need((flags & UTF8) !== 0 || bytes.every((byte) => byte < 0x80));
  need(!/[\p{Cc}\p{Cf}\\:*?"<>|]/u.test(name));
  const parts = (name.endsWith('/') ? name.slice(0, -1) : name).split('/');
  need(parts.length <= MAX_DEPTH);
  // A trailing dot or space also covers "." and "..".
  need(parts.every((part) => part !== '' && !/[. ]$/.test(part) && !DEVICE.test(part)));
  need(!SIGNING.test(name));
  return name;
}

function checkExtra(extra: Buffer): void {
  let at = 0;
  while (at < extra.length) {
    need(at + 4 <= extra.length && EXTRAS.has(extra.readUInt16LE(at)));
    at += 4 + extra.readUInt16LE(at + 2);
  }
  need(at === extra.length);
}

function read(src: Buffer): Archive {
  need(src.length >= 22 && src.length <= MAX_ARCHIVE);
  const at = src.lastIndexOf(END);
  need(at >= 0 && at + 22 <= src.length);
  need(at + 22 + src.readUInt16LE(at + 20) === src.length);
  // Plain text only: whole-file signatures live here, as could a second end record.
  const comment = src.toString('latin1', at + 22);
  need(/^[\t\n\r -~]*$/.test(comment) && !/signed by|-----BEGIN/i.test(comment));
  need(at < 20 || src.readUInt32LE(at - 20) !== ZIP64_LOCATOR);

  const count = src.readUInt16LE(at + 10);
  const start = src.readUInt32LE(at + 16);
  need(src.readUInt32LE(at + 4) === 0 && src.readUInt16LE(at + 8) === count);
  need(count < MAX_ENTRIES && start + src.readUInt32LE(at + 12) === at);

  const entries: Entry[] = [];
  const names = new Set<string>();
  const files = new Set<string>();
  let cursor = start;
  // Local records must run from byte 0 to the central directory: no stub, gap or overlap.
  let offset = 0;
  let total = 0;
  for (let index = 0; index < count; index++) {
    need(cursor + 46 <= at && src.readUInt32LE(cursor) === CENTRAL);
    const nameLength = src.readUInt16LE(cursor + 28);
    const extraEnd = 46 + nameLength + src.readUInt16LE(cursor + 30);
    const next = cursor + extraEnd + src.readUInt16LE(cursor + 32);
    need(next <= at);
    const central = src.subarray(cursor, next);
    const flags = central.readUInt16LE(8);
    const method = central.readUInt16LE(10);
    const crc = central.readUInt32LE(16);
    const packed = central.readUInt32LE(20);
    const size = central.readUInt32LE(24);
    need(central.readUInt16LE(6) <= 20 && (flags & ~(UTF8 | DEFLATE_HINTS)) === 0);
    need(
      method === DEFLATED
        ? central.readUInt16LE(6) === 20
        : method === STORED && packed === size && !(flags & DEFLATE_HINTS),
    );
    total += size;
    need(size <= MAX_FILE && total <= MAX_TOTAL);
    need(central.readUInt16LE(34) === 0 && central.readUInt32LE(42) === offset);

    need(offset + 30 <= start && src.readUInt32LE(offset) === LOCAL);
    const dataAt = offset + 30 + src.readUInt16LE(offset + 26) + src.readUInt16LE(offset + 28);
    need(dataAt + packed <= start);
    const local = src.subarray(offset, dataAt);
    // Version, flags, method, time, date, CRC, both sizes and name length must agree.
    need(local.subarray(4, 28).equals(central.subarray(6, 30)));
    const rawName = central.subarray(46, 46 + nameLength);
    need(local.subarray(30, 30 + nameLength).equals(rawName));
    checkExtra(local.subarray(30 + nameLength));
    checkExtra(central.subarray(46 + nameLength, extraEnd));

    const name = safeName(rawName, flags);
    const directory = name.endsWith('/');
    const attributes = central.readUInt32LE(38);
    const type = (attributes >>> 16) & 0o170000;
    // Regular files and directories only: no symlinks, devices or reparse points.
    need(type === 0 || type === (directory ? 0o040000 : 0o100000));
    need((attributes & 0x400) === 0);
    need(directory ? size === 0 : (attributes & 0x10) === 0);
    // Names that collide on a case-insensitive or normalizing file system are duplicates.
    const key = name.replace(/\/$/, '').normalize('NFC').toUpperCase().toLowerCase();
    need(!names.has(key));
    names.add(key);
    if (!directory) files.add(key);

    const data = src.subarray(dataAt, dataAt + packed);
    const entry: Entry = { name, local, central, method, data, size, crc };
    expand(entry);
    entries.push(entry);
    cursor = next;
    offset = dataAt + packed;
  }
  need(cursor === at && offset === start);
  for (const key of names) {
    for (let slash = key.indexOf('/'); slash >= 0; slash = key.indexOf('/', slash + 1)) {
      need(!files.has(key.slice(0, slash)));
    }
  }
  return { entries, end: src.subarray(at) };
}

function parse(src: Buffer): Archive | undefined {
  try {
    return read(src);
  } catch {
    return undefined;
  }
}

function without(header: Buffer, ...fields: [at: number, length: number][]): Buffer {
  const copy = Buffer.from(header);
  for (const [at, length] of fields) copy.fill(0, at, at + length);
  return copy;
}

/**
 * True when both archives are supported, hold the same bytes under the same metadata in the
 * same order, and differ only in compressed data, sizes, offsets or stored becoming deflate.
 */
export function sameZipPayload(original: Buffer, trial: Buffer): boolean {
  const before = parse(original);
  const after = parse(trial);
  if (!before || !after || before.entries.length !== after.entries.length) return false;
  if (!without(before.end, [16, 4]).equals(without(after.end, [16, 4]))) return false;
  return before.entries.every((a, index) => {
    const b = after.entries[index]!;
    return (
      (b.method === a.method || b.method === DEFLATED) &&
      without(a.local, [8, 2], [18, 4]).equals(without(b.local, [8, 2], [18, 4])) &&
      without(a.central, [10, 2], [20, 4], [42, 4]).equals(without(b.central, [10, 2], [20, 4], [42, 4])) &&
      expand(a).equals(expand(b))
    );
  });
}

/** A strictly smaller, verified copy of the archive, or undefined if unsupported or no gain. */
export function shrinkZip(src: Buffer): Buffer | undefined {
  const archive = parse(src);
  if (!archive) return undefined;
  const records: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [index, entry] of archive.entries.entries()) {
    let { method, data } = entry;
    // Deflate needs version 2.0 and versions are never rewritten.
    // EPUB and OpenDocument require a leading "mimetype" to stay stored.
    const eligible =
      method === DEFLATED ||
      (entry.central.readUInt16LE(6) >= 20 && !(index === 0 && entry.name === 'mimetype'));
    if (eligible) {
      const packed = deflateRawSync(expand(entry), { level: 9, memLevel: 9 });
      if (packed.length < data.length) {
        method = DEFLATED;
        data = packed;
      }
    }
    const local = Buffer.from(entry.local);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    const central = Buffer.from(entry.central);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(offset, 42);
    records.push(local, data);
    directory.push(central);
    offset += local.length + data.length;
  }
  const end = Buffer.from(archive.end);
  end.writeUInt32LE(offset, 16);
  const out = Buffer.concat([...records, ...directory, end]);
  return out.length < src.length && sameZipPayload(src, out) ? out : undefined;
}
