import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { crc32, deflateSync, gzipSync, inflateSync } from 'node:zlib';
import { samePngPayload, shrinkPng } from '../dist/size/png.js';
import { Encoder } from '../dist/size/pack.js';

const MiB = 1024 * 1024;
const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunk(type, data = Buffer.alloc(0)) {
  const bytes = Buffer.from(data);
  const out = Buffer.alloc(bytes.length + 12);
  out.writeUInt32BE(bytes.length, 0);
  out.write(type, 4, 'latin1');
  bytes.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), bytes.length + 8);
  return out;
}

function ihdr(options = {}) {
  const { width = 64, height = 64, depth = 8, colour = 2 } = options;
  const { compression = 0, filter = 0, interlace = 0 } = options;
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data.set([depth, colour, compression, filter, interlace], 8);
  return chunk('IHDR', data);
}

// Blank rows that go through all five filter types.
function scanlines(width = 64, height = 64, depth = 8, colour = 2) {
  const row = 1 + Math.ceil((width * CHANNELS[colour] * depth) / 8);
  const out = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) out[y * row] = y % 5;
  return out;
}

// Stored blocks, so that recompression always has something to gain.
const stored = (data) => deflateSync(data, { level: 0 });
const split = (stream, parts = 1) => {
  const step = Math.ceil(stream.length / parts);
  return Array.from({ length: parts }, (_, i) => chunk('IDAT', stream.subarray(i * step, (i + 1) * step)));
};
const png = (...chunks) => Buffer.concat([SIGNATURE, ...chunks]);
const end = chunk('IEND');
const pixels = scanlines();
const good = () => split(stored(pixels), 3);
const base = png(ihdr(), ...good(), end);

test('one encoder can reject a corrupt input and verify subsequent PNG copies', async (t) => {
  const worker = new Encoder();
  t.after(() => worker.close());
  const digest = Buffer.from(base);
  assert.equal(await worker.shrink('png', base.subarray(0, 20)), undefined);
  const result = await worker.shrink('png', base);
  assert.ok(result.length < base.length && samePngPayload(base, result));
  assert.deepEqual(digest, base);
  await assert.rejects(worker.shrink('png', base, AbortSignal.abort()), /abort/i);
});

function chunks(file) {
  const found = [];
  for (let at = 8, next = 8; at < file.length; at = next) {
    next = at + 12 + file.readUInt32BE(at);
    found.push({
      type: file.toString('latin1', at + 4, at + 8),
      raw: file.subarray(at, next),
      data: file.subarray(at + 8, next - 4),
    });
  }
  return found;
}
const others = (file) =>
  Buffer.concat(
    chunks(file)
      .filter((c) => c.type !== 'IDAT')
      .map((c) => c.raw),
  );
const filtered = (file) =>
  inflateSync(
    Buffer.concat(
      chunks(file)
        .filter((c) => c.type === 'IDAT')
        .map((c) => c.data),
    ),
  );

function flipped(file, at, mask = 0xff) {
  const copy = Buffer.from(file);
  copy[at] ^= mask;
  return copy;
}

test('png: repacks IDAT into one smaller chunk and keeps every other byte', () => {
  const src = png(
    ihdr(),
    chunk('gAMA', [0, 0, 0xb1, 0x8f]),
    chunk('pHYs', Buffer.alloc(9, 1)),
    chunk('tEXt', 'Title\0one'),
    chunk('prVt', 'private and safe to copy'),
    ...split(stored(pixels), 4),
    chunk('tIME', Buffer.alloc(7, 1)),
    chunk('tEXt', 'Title\0two'),
    end,
  );
  const before = Buffer.from(src);
  const out = shrinkPng(src);
  assert.ok(out && out.length < src.length);
  assert.deepEqual(src, before);
  assert.deepEqual(
    chunks(out).map((c) => c.type),
    ['IHDR', 'gAMA', 'pHYs', 'tEXt', 'prVt', 'IDAT', 'tIME', 'tEXt', 'IEND'],
  );
  assert.deepEqual(others(out), others(src));
  assert.deepEqual(filtered(out), pixels);
  assert.equal(samePngPayload(src, out), true);
  assert.equal(shrinkPng(out), undefined);
});

test('png: joins a split stream, empty chunks included', () => {
  const src = png(
    ihdr(),
    chunk('IDAT'),
    ...split(deflateSync(pixels, { level: 9 }), 5),
    chunk('IDAT'),
    end,
  );
  const out = shrinkPng(src);
  assert.ok(out && out.length < src.length);
  assert.equal(chunks(out).filter((c) => c.type === 'IDAT').length, 1);
  assert.deepEqual(filtered(out), pixels);
});

test('png: every legal colour type and bit depth', () => {
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  for (const [key, list] of Object.entries(depths)) {
    for (const depth of list) {
      const colour = Number(key);
      const raw = scanlines(67, 64, depth, colour);
      const palette = colour === 3 ? [chunk('PLTE', Buffer.alloc(6))] : [];
      const src = png(ihdr({ width: 67, depth, colour }), ...palette, ...split(stored(raw)), end);
      const out = shrinkPng(src);
      assert.ok(out, `colour ${colour}, depth ${depth}`);
      assert.deepEqual(filtered(out), raw);
    }
  }
});

test('png: accepts palette companions in their legal places', () => {
  const src = png(
    ihdr({ colour: 3 }),
    chunk('sRGB', [0]),
    chunk('PLTE', Buffer.alloc(6)),
    chunk('tRNS', [0, 255]),
    chunk('bKGD', [1]),
    chunk('hIST', Buffer.alloc(4)),
    ...split(stored(scanlines(64, 64, 8, 3))),
    end,
  );
  const out = shrinkPng(src);
  assert.ok(out);
  assert.deepEqual(others(out), others(src));
});

test('png: leaves unsupported, ambiguous and corrupt files alone', () => {
  const around = (before = [], after = []) => png(ihdr(), ...before, ...good(), ...after, end);
  const header = (options) => png(ihdr(options), ...good(), end);
  const stream = (bytes) => png(ihdr(), ...split(bytes), end);
  const plte = (size = 6) => chunk('PLTE', Buffer.alloc(size));
  const indexed = (before, after = [], depth = 8) =>
    png(
      ihdr({ colour: 3, depth }),
      ...before,
      ...split(stored(scanlines(64, 64, depth, 3))),
      ...after,
      end,
    );
  const gama = chunk('gAMA', [0, 0, 0xb1, 0x8f]);
  const badFilter = Buffer.from(pixels);
  badFilter[193 * 3] = 5;
  const parts = good();
  const complete = stored(pixels);

  // The controls show that the cases below fail for their own defect.
  assert.ok(shrinkPng(around()));
  assert.ok(shrinkPng(indexed([plte()])));

  const cases = {
    'wrong signature': flipped(base, 1),
    'bad CRC': flipped(base, 8 + 24),
    'trailing byte': Buffer.concat([base, Buffer.alloc(1)]),
    'chunk after IEND': Buffer.concat([base, chunk('tEXt', 'a\0b')]),
    'missing IEND': png(ihdr(), ...good()),
    'IEND with data': png(ihdr(), ...good(), chunk('IEND', [0])),
    'no IDAT': png(ihdr(), end),
    'IHDR not first': png(gama, ihdr(), ...good(), end),
    'second IHDR': around([ihdr()]),
    'long IHDR': png(chunk('IHDR', Buffer.alloc(14)), ...good(), end),
    'zero width': header({ width: 0 }),
    'zero height': header({ height: 0 }),
    'illegal depth': header({ depth: 4 }),
    'illegal colour type': header({ colour: 5 }),
    'compression method': header({ compression: 1 }),
    'filter method': header({ filter: 1 }),
    interlaced: header({ interlace: 1 }),
    'filter byte': stream(stored(badFilter)),
    'short scanlines': stream(stored(pixels.subarray(0, -1))),
    'long scanlines': stream(stored(Buffer.concat([pixels, Buffer.alloc(1)]))),
    'byte after zlib stream': stream(Buffer.concat([complete, Buffer.alloc(1)])),
    'second zlib stream': stream(Buffer.concat([complete, complete])),
    'truncated zlib stream': stream(complete.subarray(0, -4)),
    'bad Adler-32': stream(flipped(complete, complete.length - 1)),
    'preset dictionary': stream(deflateSync(pixels, { dictionary: Buffer.from('abc') })),
    gzip: stream(gzipSync(pixels, { level: 0 })),
    'split IDAT run': png(ihdr(), parts[0], chunk('tEXt', 'a\0b'), ...parts.slice(1), end),
    'missing palette': indexed([]),
    'late palette': indexed([], [plte()]),
    'suggested palette after IDAT': around([], [plte()]),
    'empty palette': indexed([plte(0)]),
    'ragged palette': indexed([plte(4)]),
    'palette beyond depth': indexed([plte(9)], [], 1),
    'second palette': indexed([plte(), plte()]),
    'palette on greyscale': png(
      ihdr({ colour: 0 }),
      plte(),
      ...split(stored(scanlines(64, 64, 8, 0))),
      end,
    ),
    'unknown critical chunk': around([chunk('ABCD')]),
    'reserved bit': around([chunk('prvt')]),
    'non-letter type': around([chunk('te1t')]),
    'unknown unsafe-to-copy chunk': around([chunk('prVT')]),
    'APNG control': around([chunk('acTL', Buffer.alloc(8))]),
    'APNG frame control': around([chunk('fcTL', Buffer.alloc(26))]),
    'APNG frame data': around([], [chunk('fdAT', Buffer.alloc(8))]),
    'PNG signature chunk': around([chunk('dSIG', 'signed')]),
    'content credentials': around([chunk('caBX', 'signed')]),
    'IDAT offsets': around([chunk('iDOT', Buffer.alloc(28))]),
    'gAMA after PLTE': indexed([plte(), gama]),
    'gAMA after IDAT': around([], [gama]),
    'pHYs after IDAT': around([], [chunk('pHYs', Buffer.alloc(9))]),
    'second gAMA': around([gama, gama]),
    'tRNS before PLTE': indexed([chunk('tRNS', [0]), plte()]),
    'bKGD before PLTE': indexed([chunk('bKGD', [0]), plte()]),
    'hIST without PLTE': around([chunk('hIST')]),
    'tRNS with alpha': png(
      ihdr({ colour: 6 }),
      chunk('tRNS', Buffer.alloc(6)),
      ...split(stored(scanlines(64, 64, 8, 6))),
      end,
    ),
    'tRNS of wrong length': around([chunk('tRNS', Buffer.alloc(2))]),
  };
  for (const [name, file] of Object.entries(cases)) {
    assert.equal(shrinkPng(file), undefined, name);
    assert.equal(samePngPayload(file, file), false, name);
  }
});

test('png: any single damaged or missing byte is refused', () => {
  const src = png(ihdr({ width: 8, height: 8 }), ...split(stored(scanlines(8, 8)), 2), end);
  assert.ok(shrinkPng(src));
  for (let at = 0; at < src.length; at++) {
    assert.equal(shrinkPng(flipped(src, at)), undefined, `byte ${at}`);
    assert.equal(shrinkPng(flipped(src, at, 1)), undefined, `bit in byte ${at}`);
    assert.equal(shrinkPng(src.subarray(0, at)), undefined, `length ${at}`);
  }
});

test('png: payload comparison notices every change except compression', () => {
  const note = chunk('tEXt', 'a\0b');
  const file = (head, raw = pixels, tail = [], first = ihdr()) =>
    png(first, ...head, ...split(stored(raw)), ...tail, end);
  const src = file([note]);
  const changed = Buffer.from(pixels);
  changed[1] = 1;

  assert.equal(samePngPayload(src, src), true);
  assert.equal(samePngPayload(src, png(ihdr(), note, ...split(deflateSync(pixels), 2), end)), true);
  const different = {
    'edited metadata': file([chunk('tEXt', 'a\0c')]),
    'moved metadata': file([], pixels, [note]),
    'removed metadata': file([]),
    'added metadata': file([note, note]),
    'changed pixel': file([note], changed),
    // same scanline bytes, read as another image
    'changed header': file([note], pixels, [], ihdr({ width: 192, colour: 0 })),
    corrupt: flipped(src, src.length - 1),
  };
  for (const [name, trial] of Object.entries(different)) {
    assert.equal(samePngPayload(src, trial), false, name);
    assert.equal(samePngPayload(trial, src), false, name);
  }
});

test('png: the input limit is 16 MiB', () => {
  const sized = (size) =>
    png(ihdr(), chunk('tEXt', Buffer.alloc(size - base.length - 12, 65)), ...good(), end);
  const largest = sized(16 * MiB);
  assert.equal(largest.length, 16 * MiB);
  assert.ok(shrinkPng(largest));
  const tooLarge = sized(16 * MiB + 1);
  assert.equal(shrinkPng(tooLarge), undefined);
  assert.equal(samePngPayload(tooLarge, tooLarge), false);
});

test('png: the scanline limit is 64 MiB and inflation is bounded', () => {
  const grey = (height) =>
    png(
      ihdr({ width: 65535, height, colour: 0 }),
      ...split(deflateSync(Buffer.alloc(65536 * height), { level: 1 }), 2),
      end,
    );
  assert.ok(shrinkPng(grey(1024)));
  assert.equal(shrinkPng(grey(1025)), undefined);

  const bomb = png(ihdr({ width: 1, height: 1 }), ...split(deflateSync(Buffer.alloc(8 * MiB)), 2), end);
  assert.equal(shrinkPng(bomb), undefined);

  const vast = { width: 0x7fffffff, height: 0x7fffffff, depth: 16, colour: 6 };
  assert.equal(shrinkPng(png(ihdr(vast), ...good(), end)), undefined);
});

test('png: the repository logo is supported and stays equivalent', () => {
  const src = readFileSync(new URL('../docs/assets/logo-256.png', import.meta.url));
  assert.equal(samePngPayload(src, src), true);
  const out = shrinkPng(src);
  if (out === undefined) return;
  assert.ok(out.length < src.length);
  assert.deepEqual(others(out), others(src));
  assert.deepEqual(filtered(out), filtered(src));
});
