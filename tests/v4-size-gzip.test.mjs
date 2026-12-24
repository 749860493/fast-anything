import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { crc32, deflateRawSync, gunzipSync } from 'node:zlib';
import { repackGzip, sameGzipPayload } from '../dist/size/gzip.js';

const text = Buffer.from('the same line, over and over\n'.repeat(200));

// A writer that can also build the members that must be refused. It uses stored blocks by default,
// so that anything wrongly accepted would also shrink.
function gzip(data, { level = 0, name, comment, extra, hcrc, flags = 0, time = 0x60000000 } = {}) {
  const fixed = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
  fixed.writeUInt32LE(time, 4);
  const fields = [];
  if (extra) {
    const length = Buffer.alloc(2);
    length.writeUInt16LE(extra.length);
    fields.push(length, extra);
  }
  if (name !== undefined) fields.push(Buffer.from(`${name}\0`, 'latin1'));
  if (comment !== undefined) fields.push(Buffer.from(`${comment}\0`, 'latin1'));
  fixed[3] =
    flags |
    (hcrc ? 2 : 0) |
    (extra ? 4 : 0) |
    (name !== undefined ? 8 : 0) |
    (comment !== undefined ? 16 : 0);
  let header = Buffer.concat([fixed, ...fields]);
  if (hcrc) {
    const check = Buffer.alloc(2);
    check.writeUInt16LE(crc32(header) & 0xffff);
    header = Buffer.concat([header, check]);
  }
  const footer = Buffer.alloc(8);
  footer.writeUInt32LE(crc32(data), 0);
  footer.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, deflateRawSync(data, { level, memLevel: 9 }), footer]);
}

// One ustar file entry and the end blocks.
function tar(name, data) {
  const head = Buffer.alloc(512);
  head.write(name, 0);
  head.write('0000644\0', 100);
  head.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  head.fill(' ', 148, 156);
  head.write('0', 156);
  head.write('ustar\x0000', 257);
  const sum = head.reduce((total, byte) => total + byte, 0);
  head.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([head, data, padding, Buffer.alloc(1024)]);
}

async function vault(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fa-gzip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = async (file, bytes) => {
    const path = join(dir, file);
    await writeFile(path, bytes);
    return path;
  };
  return { dir, put, out: join(dir, 'out.gz') };
}

test('shrinks a tgz, keeping header, footer and content, and leaves the source alone', async (t) => {
  const { put, out } = await vault(t);
  const archive = tar('app/main.js', text);
  const bytes = gzip(archive);
  const source = await put('release.tgz', bytes);
  assert.equal(await repackGzip(source, out), true);
  const packed = await readFile(out);
  assert.ok(packed.length < bytes.length);
  assert.deepEqual(packed.subarray(0, 10), bytes.subarray(0, 10));
  assert.deepEqual(packed.subarray(-8), bytes.subarray(-8));
  assert.deepEqual(gunzipSync(packed), archive);
  assert.deepEqual(await readFile(source), bytes);
  assert.equal(await sameGzipPayload(source, out), true);
  if (process.platform !== 'win32') assert.equal((await stat(out)).mode & 0o777, 0o600);
});

test('keeps the name, comment, timestamp, text flag and header CRC byte for byte', async (t) => {
  const { put, out } = await vault(t);
  const bytes = gzip(text, { name: 'città.log', comment: 'nightly', hcrc: true, flags: 1 });
  const source = await put('a.gz', bytes);
  assert.equal(await repackGzip(source, out), true);
  const header = 10 + 'città.log\0nightly\0'.length + 2;
  assert.deepEqual((await readFile(out)).subarray(0, header), bytes.subarray(0, header));
});

test('handles a body of many chunks and an empty payload', async (t) => {
  const { dir, put } = await vault(t);
  for (const [index, data] of [Buffer.alloc(300_000, text), Buffer.alloc(0)].entries()) {
    const source = await put(`${index}.gz`, gzip(data));
    const out = join(dir, `${index}.out.gz`);
    assert.equal(await repackGzip(source, out), true);
    assert.deepEqual(gunzipSync(await readFile(out)), data);
  }
});

test('refuses damaged, unsupported, trailing and multi-member input without output', async (t) => {
  const { put, out } = await vault(t);
  const good = gzip(text, { name: 'a.txt' });
  const flip = (source, at) => {
    const copy = Buffer.from(source);
    copy[at < 0 ? copy.length + at : at] ^= 1;
    return copy;
  };
  const unterminated = Buffer.concat([gzip(text, { name: '' }).subarray(0, 10), Buffer.alloc(40, 1)]);
  const badBlock = Buffer.from(good);
  badBlock[16] = 7; // the reserved deflate block type
  const cases = {
    magic: flip(good, 0),
    method: flip(good, 2),
    'reserved flag': gzip(text, { flags: 0x20 }),
    'extra field': gzip(text, { extra: Buffer.from('BC\x02\0\0\0', 'latin1') }),
    'unterminated name': unterminated,
    'header CRC': flip(gzip(text, { hcrc: true }), 4),
    'content CRC': flip(good, -8),
    'content length': flip(good, -4),
    'deflate data': badBlock,
    'trailing byte': Buffer.concat([good, Buffer.from([0])]),
    'trailing padding': Buffer.concat([good, Buffer.alloc(300_000)]),
    'two members': Buffer.concat([good, good]),
    'two large members': Buffer.concat([gzip(Buffer.alloc(300_000, text)), good]),
  };
  for (const [label, bytes] of Object.entries(cases)) {
    const source = await put('bad.gz', bytes);
    assert.equal(await repackGzip(source, out), false, label);
    assert.equal(await sameGzipPayload(source, source), false, label);
    assert.equal(existsSync(out), false, label);
  }
});

test('refuses every truncation of a member', async (t) => {
  const { put, out } = await vault(t);
  const good = gzip(Buffer.from('short '.repeat(8)), { name: 'n' });
  for (let length = 0; length < good.length; length++) {
    const source = await put('short.gz', good.subarray(0, length));
    assert.equal(await repackGzip(source, out), false, `length ${length}`);
    assert.equal(existsSync(out), false, `length ${length}`);
  }
});

test('leaves nothing behind when level 9 gains nothing', async (t) => {
  const { put, out } = await vault(t);
  const source = await put('best.gz', gzip(text, { level: 9 }));
  assert.equal(await repackGzip(source, out), false);
  assert.equal(existsSync(out), false);
  assert.equal(await sameGzipPayload(source, source), true);
});

test('never overwrites or removes an existing file', async (t) => {
  const { put, out } = await vault(t);
  const bytes = gzip(text);
  const source = await put('a.gz', bytes);
  await writeFile(out, 'mine');
  assert.equal(await repackGzip(source, out), false);
  assert.equal(String(await readFile(out)), 'mine');
  for (const same of [source, relative(process.cwd(), source)]) {
    assert.equal(await repackGzip(source, same), false);
    assert.deepEqual(await readFile(source), bytes);
  }
});

test('refuses a directory and propagates file system errors', async (t) => {
  const { dir, put, out } = await vault(t);
  const source = await put('a.gz', gzip(text));
  assert.equal(await repackGzip(dir, out), false);
  await assert.rejects(repackGzip(join(dir, 'missing.gz'), out), { code: 'ENOENT' });
  await assert.rejects(repackGzip(source, join(dir, 'missing', 'out.gz')), { code: 'ENOENT' });
  await assert.rejects(sameGzipPayload(source, out), { code: 'ENOENT' });
  assert.equal(existsSync(out), false);
});

test('propagates an abort, before starting or midway, and removes the output', async (t) => {
  const { put, out } = await vault(t);
  const source = await put('a.gz', gzip(Buffer.alloc(4 * 1024 * 1024, text)));
  const aborted = { name: 'AbortError' };
  await assert.rejects(repackGzip(source, out, AbortSignal.abort()), aborted);
  await assert.rejects(sameGzipPayload(source, source, AbortSignal.abort()), aborted);
  assert.equal(existsSync(out), false);

  // Abort as soon as the output exists, while the body is still streaming.
  const controller = new AbortController();
  let finished = false;
  t.after(() => (finished = true));
  const watch = () => {
    if (existsSync(out)) controller.abort();
    else if (!finished) setImmediate(watch);
  };
  setImmediate(watch);
  await assert.rejects(repackGzip(source, out, controller.signal), aborted);
  assert.equal(existsSync(out), false);
});

test('payload comparison accepts recompression only', async (t) => {
  const { put } = await vault(t);
  const options = { name: 'a' };
  const source = await put('a.gz', gzip(text, options));
  const same = async (bytes) => sameGzipPayload(source, await put('b.gz', bytes));
  assert.equal(await same(gzip(text, { ...options, level: 9 })), true);
  assert.equal(await same(gzip(Buffer.from(text).fill('x', 0, 1), options)), false, 'content');
  assert.equal(await same(gzip(text, { name: 'b' })), false, 'name');
  assert.equal(await same(gzip(text, { ...options, time: 1 })), false, 'timestamp');
  const broken = gzip(text, options);
  broken[broken.length - 9] ^= 1; // the last stored content byte
  assert.equal(await same(broken), false, 'body does not match its footer');
});
