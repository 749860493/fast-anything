import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { sameZipPayload, shrinkZip } from '../dist/size/zip.js';
import { Encoder } from '../dist/size/pack.js';

const MIB = 1024 * 1024;
const text = 'the same line, over and over\n'.repeat(200);
const filler = { name: 'filler.txt', data: text };

test('a ZIP worker keeps caller buffers intact and refuses a signed archive', async (t) => {
  const worker = new Encoder();
  t.after(() => worker.close());
  const original = zip([filler]);
  const digest = Buffer.from(original);
  const packed = await worker.shrink('zip', original);
  assert.ok(packed.length < original.length && sameZipPayload(original, packed));
  assert.deepEqual(original, digest);
  assert.equal(await worker.shrink('zip', zip([filler, { name: 'signature.sig' }])), undefined);
});

// A classic writer. Each option can lie, to build the archives that must be refused.
function zip(files, { comment = '' } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const data = Buffer.from(file.data ?? '');
    const name = Buffer.from(file.name);
    const method = file.method ?? 0;
    const packed = file.packed ?? (method === 8 ? deflateRawSync(data, { level: file.level ?? 1 }) : data);
    const extra = file.extra ?? Buffer.alloc(0);
    const note = Buffer.from(file.comment ?? '');

    const shared = Buffer.alloc(24);
    shared.writeUInt16LE(file.version ?? 20, 0);
    shared.writeUInt16LE(file.flags ?? 0, 2);
    shared.writeUInt16LE(method, 4);
    shared.writeUInt16LE(0x6c32, 6);
    shared.writeUInt16LE(0x5921, 8);
    shared.writeUInt32LE(file.crc ?? crc32(data), 10);
    shared.writeUInt32LE(packed.length, 14);
    shared.writeUInt32LE(file.size ?? data.length, 18);
    shared.writeUInt16LE(name.length, 22);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    shared.copy(local, 4);
    local.writeUInt16LE(extra.length, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    shared.copy(central, 6);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt16LE(note.length, 32);
    central.writeUInt32LE(file.attributes ?? 0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, extra, packed);
    centrals.push(central, name, extra, note);
    offset += local.length + name.length + extra.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const tail = Buffer.from(comment, 'latin1');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(tail.length, 20);
  return Buffer.concat([...locals, directory, end, tail]);
}

function field(id, body = Buffer.alloc(5)) {
  const head = Buffer.alloc(4);
  head.writeUInt16LE(id, 0);
  head.writeUInt16LE(body.length, 2);
  return Buffer.concat([head, body]);
}

function patch(source, change) {
  const copy = Buffer.from(source);
  change(copy);
  return copy;
}

const centralAt = (archive) =>
  archive.readUInt32LE(archive.lastIndexOf(Buffer.from('504b0506', 'hex')) + 16);
const accepted = (archive) => sameZipPayload(archive, archive);

function refused(archive, label) {
  assert.equal(shrinkZip(archive), undefined, label);
  assert.equal(accepted(archive), false, label);
}

function shrunk(archive) {
  const out = shrinkZip(archive);
  assert.ok(out, 'expected a smaller archive');
  assert.ok(out.length < archive.length);
  assert.equal(sameZipPayload(archive, out), true);
  return out;
}

test('shrinks stored and weakly deflated entries and keeps order and metadata', () => {
  const stamp = field(0x5455);
  const archive = zip(
    [
      { name: 'b/', attributes: ((0o40775 << 16) | 0x10) >>> 0 },
      { name: 'b/stored.txt', data: text, extra: stamp, comment: 'kept note' },
      {
        name: 'a.txt',
        data: text.repeat(20),
        method: 8,
        level: 0,
        attributes: (0o100755 << 16) >>> 0,
      },
      { name: 'random.bin', data: randomBytes(512) },
      { name: 'empty' },
    ],
    { comment: 'release notes' },
  );
  const out = shrunk(archive);
  assert.ok(out.length < 4_000, 'both the stored and the weakly deflated entry shrank');
  assert.ok(out.includes('kept note'));
  assert.ok(out.includes(stamp));
  assert.equal(out.subarray(-13).toString(), 'release notes');
  assert.equal(out.readUInt16LE(out.length - 12 - 13), 5);
  const methods = [];
  let at = centralAt(out);
  for (let index = 0; index < 5; index++) {
    methods.push(out.readUInt16LE(at + 10));
    assert.equal(out.readUInt32LE(at + 12), 0x59216c32);
    at += 46 + out.readUInt16LE(at + 28) + out.readUInt16LE(at + 30) + out.readUInt16LE(at + 32);
  }
  assert.deepEqual(methods, [0, 8, 8, 0, 0]);
  assert.equal(shrinkZip(out), undefined, 'a second pass gains nothing');
});

test('returns undefined when nothing may be compressed', () => {
  for (const file of [
    { name: 'random.bin', data: randomBytes(4096) },
    { name: 'old.txt', data: text, version: 10 },
    { name: 'mimetype', data: text },
  ]) {
    const archive = zip([file]);
    assert.equal(accepted(archive), true, file.name);
    assert.equal(shrinkZip(archive), undefined, file.name);
  }
  assert.equal(shrinkZip(zip([])), undefined);
});

test('accepts UTF-8 names only when declared and well formed', () => {
  const name = 'città/β.txt';
  shrunk(zip([{ name, data: text, flags: 0x800 }]));
  refused(zip([{ name, data: text }]), 'undeclared encoding');
  refused(zip([{ name: Buffer.from([0x61, 0xff]), data: text, flags: 0x800 }]), 'invalid UTF-8');
});

test('refuses unsafe, duplicate and conflicting names', () => {
  const unsafe = [
    '',
    '/',
    '../a',
    'a/../b',
    './a',
    '/abs',
    'a//b',
    'C:/a',
    'a\\b',
    'a:stream',
    'CON',
    'dir/nul.txt',
    'trailing.',
    'trailing ',
    'line\nbreak',
    'nul\0byte',
    'x'.repeat(1025),
  ];
  for (const name of unsafe) refused(zip([filler, { name, data: 'x' }]), JSON.stringify(name));
  refused(zip([filler, { name: '\u202etxt.exe', flags: 0x800 }]), 'bidi override');
  for (const [first, second] of [
    ['a', 'a'],
    ['a', 'A'],
    ['a', 'a/'],
    ['a', 'a/b'],
    ['a/b', 'A'],
    ['é', 'é'.normalize('NFD')],
  ]) {
    refused(
      zip([filler, { name: first, flags: 0x800 }, { name: second, flags: 0x800 }]),
      `${first} + ${second}`,
    );
  }
});

test('refuses signing files, signature comments and non-text comments', () => {
  for (const name of [
    'META-INF/MANIFEST.MF',
    'meta-inf/CERT.RSA',
    '_xmlsignatures/sig1.xml',
    'Payload/_CodeSignature/CodeResources',
    'AppxBlockMap.xml',
    '.signature.p7s',
    'release.tar.asc',
  ]) {
    refused(zip([filler, { name, data: 'x' }]), name);
  }
  for (const comment of ['signed by SignApk', '-----BEGIN PGP SIGNATURE-----', 'a\0b', 'PK\x05\x06']) {
    refused(zip([filler], { comment }), JSON.stringify(comment));
  }
});

test('refuses links, encryption, descriptors, ZIP64 and unknown features', () => {
  const cases = {
    symlink: { attributes: (0o120777 << 16) >>> 0 },
    device: { attributes: (0o020666 << 16) >>> 0 },
    'reparse point': { attributes: 0x400 },
    'directory bit on a file': { attributes: 0x10 },
    encrypted: { flags: 1 },
    descriptor: { flags: 8 },
    'strong encryption': { flags: 0x40 },
    bzip2: { method: 12 },
    'version 4.5': { version: 45 },
    'ZIP64 extra': { extra: field(0x0001, Buffer.alloc(16)) },
    'unicode path extra': { extra: field(0x7075) },
    'unknown extra': { extra: field(0x1234) },
    'short extra': { extra: Buffer.from([0x55, 0x54, 9, 0, 1]) },
  };
  for (const [label, options] of Object.entries(cases)) {
    refused(zip([{ name: 'a', data: text, ...options }]), label);
  }
  refused(zip([{ name: 'd/', data: 'x' }]), 'directory with content');
});

test('refuses corrupt data and unused deflate input', () => {
  const good = deflateRawSync(text);
  const cases = {
    'bad CRC': { crc: 1 },
    'declared too short': { size: text.length - 1 },
    'declared too long': { size: text.length + 1 },
    'trailing byte': { packed: Buffer.concat([good, Buffer.from([0])]) },
    'second stream': { packed: Buffer.concat([good, deflateRawSync('more')]) },
    'truncated stream': { packed: good.subarray(0, -1) },
    'no stream': { packed: Buffer.alloc(0) },
  };
  for (const [label, options] of Object.entries(cases)) {
    refused(zip([{ name: 'a', data: text, method: 8, ...options }]), label);
  }
  refused(zip([{ name: 'a', data: text, size: 1 }]), 'stored sizes differ');
});

test('refuses inconsistent layout', () => {
  const archive = zip([filler, { name: 'b', data: text }]);
  assert.equal(accepted(archive), true);
  const central = centralAt(archive);
  const second = central + 46 + filler.name.length;
  const end = archive.length - 22;
  const cases = {
    'executable stub': Buffer.concat([Buffer.from('MZ'), archive]),
    'trailing data': Buffer.concat([archive, Buffer.from([0])]),
    'local name differs': patch(archive, (copy) => copy.write('F', 30)),
    'local time differs': patch(archive, (copy) => copy.writeUInt16LE(1, 10)),
    'overlapping records': patch(archive, (copy) => copy.writeUInt32LE(0, second + 42)),
    'other disk': patch(archive, (copy) => copy.writeUInt16LE(1, end + 4)),
    'entry on other disk': patch(archive, (copy) => copy.writeUInt16LE(1, central + 34)),
    'hidden central record': patch(archive, (copy) => {
      copy.writeUInt16LE(1, end + 8);
      copy.writeUInt16LE(1, end + 10);
    }),
    'missing central record': patch(archive, (copy) => {
      copy.writeUInt16LE(3, end + 8);
      copy.writeUInt16LE(3, end + 10);
    }),
    'gap before directory': patch(
      Buffer.concat([archive.subarray(0, central), Buffer.alloc(4), archive.subarray(central)]),
      (copy) => copy.writeUInt32LE(central + 4, copy.length - 6),
    ),
  };
  for (const [label, bad] of Object.entries(cases)) refused(bad, label);
});

test('never throws on truncated or bit-flipped input', () => {
  const archive = zip([
    { name: 'a', data: 'abc'.repeat(40) },
    { name: 'b', data: 'xyz'.repeat(40), method: 8, extra: field(0x5455) },
  ]);
  for (let length = 0; length < archive.length; length++) {
    assert.equal(shrinkZip(archive.subarray(0, length)), undefined);
  }
  for (let at = 0; at < archive.length; at++) {
    const bad = patch(archive, (copy) => (copy[at] ^= 0xff));
    const out = shrinkZip(bad);
    if (out) assert.equal(sameZipPayload(bad, out), true, `byte ${at}`);
  }
});

test('enforces input, entry, file and total bounds', () => {
  refused(Buffer.alloc(64 * MIB + 1), 'archive size');

  const many = (count) => zip(Array.from({ length: count }, (_, index) => ({ name: `${index}` })));
  assert.equal(accepted(many(9_999)), true);
  refused(many(10_000), 'entry count');

  const zeros = Buffer.alloc(16 * MIB);
  const full = { data: zeros, method: 8, packed: deflateRawSync(zeros) };
  assert.equal(accepted(zip([{ name: 'a', ...full }])), true);
  refused(zip([{ name: 'a', data: Buffer.alloc(16 * MIB + 1), method: 8 }]), 'file size');
  refused(zip([{ name: 'a', ...full, size: 0xffff_fffe }]), 'huge declared size');
  refused(zip([{ name: 'a', ...full, size: 10 }]), 'deflate bomb');
  const nine = Array.from({ length: 9 }, (_, index) => ({ name: `${index}`, ...full }));
  refused(zip(nine), 'total size');
});

test('payload comparison rejects every change but recompression', () => {
  const a = { name: 'a', data: text };
  const b = { name: 'b', data: 'bee', method: 8 };
  const original = zip([a, b], { comment: 'one' });
  const same = (files, comment = 'one') => sameZipPayload(original, zip(files, { comment }));
  assert.equal(same([{ ...a, method: 8 }, b]), true);
  assert.equal(same([a, { ...b, method: 0 }]), false, 'deflate to stored');
  assert.equal(same([{ ...a, data: text.toUpperCase() }, b]), false, 'content');
  assert.equal(same([b, a]), false, 'order');
  assert.equal(same([a]), false, 'count');
  assert.equal(same([a, b], 'two'), false, 'archive comment');
  assert.equal(same([{ ...a, comment: 'x' }, b]), false, 'entry comment');
  assert.equal(same([{ ...a, attributes: (0o100755 << 16) >>> 0 }, b]), false, 'mode');
  assert.equal(same([{ ...a, extra: field(0x5455) }, b]), false, 'extra field');
  assert.equal(same([{ ...a, version: 10 }, b]), false, 'version');
  assert.equal(sameZipPayload(original, Buffer.from('not a zip')), false);
});

const script = String.raw`
import io, json, sys, zipfile
if sys.argv[1] == 'make':
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as z:
        z.writestr('docs/', '')
        z.writestr('docs/a.txt', 'alpha\n' * 500)
        z.writestr('citt\u00e0/\u03b2.txt', 'beta\n' * 500, compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
        with z.open('streamed.txt', 'w') as f:
            f.write(b'gamma\n' * 500)
    sys.stdout.buffer.write(out.getvalue())
else:
    with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
        assert z.testzip() is None
        print(json.dumps([[i.filename, z.read(i).decode()] for i in z.infolist()]))
`;

test('round-trips an archive written by Python zipfile', (t) => {
  const python = ['python3', 'python'].find(
    (command) => spawnSync(command, ['-I', '-c', 'import zipfile']).status === 0,
  );
  if (!python) return t.skip('Python is not installed');
  const run = (mode, input) => {
    const result = spawnSync(python, ['-I', '-c', script, mode], { input });
    assert.equal(result.status, 0, String(result.stderr));
    return result.stdout;
  };
  const archive = run('make');
  const out = shrunk(archive);
  assert.equal(String(run('read', out)), String(run('read', archive)));
});
