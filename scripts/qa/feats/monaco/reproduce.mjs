// Compare complete distributions. Include every ineligible or unprofitable asset at original size.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const dir = join(root, 'target', 'feats');
const artifact = 'package/min';
const version = '0.58.0';
const archive = 'monaco-editor-' + version + '.tgz';
const url = 'https://registry.npmjs.org/monaco-editor/-/' + archive;
const integrity =
  'Lj5hlfT4zdM5GSG9VxTHslWnwibGBvO6d9Mq/+9zmb1CkTZnib4+uAZUKl1zg+tMHRgY2OGax6hHKZNBtldR1g==';
const hash = (b) => createHash('sha256').update(b).digest('hex');
function run(bin, args, options = {}) {
  const res = spawnSync(bin, args, {
    cwd: root,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
    ...options,
  });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout;
}
function inventory(cwd) {
  const paths = readdirSync(join(cwd, artifact), { recursive: true }).sort();
  const files = new Map();
  for (const f of paths) {
    const path = join(cwd, artifact, f);
    const st = lstatSync(path);
    if (st.isDirectory()) continue;
    assert.ok(st.isFile());
    const b = readFileSync(path);
    files.set(relative(cwd, path).split(sep).join('/'), { bytes: b.length, hash: hash(b) });
  }
  assert.equal(files.size, 141);
  return files;
}
export function checkDelivery(cwd, files, report, kind, reference) {
  const size = report.size;
  assert.equal(report.outcome, 'verified');
  assert.equal(size.artifact, artifact);
  assert.equal(size.delivery, kind);
  const { schema, changes: all, ...saved } = JSON.parse(readFileSync(size.manifest, 'utf8'));
  assert.ok(schema);
  const savedBytes = (c) => (c.transferBefore ?? c.before) - c.after;
  const selected = all.toSorted((a, b) => savedBytes(b) - savedBytes(a)).slice(0, 20);
  assert.deepEqual({ ...saved, changes: selected }, size);
  const changes = new Map(all.map((c) => [c.file, c]));
  assert.equal(changes.size, all.length);
  assert.equal(changes.size, size.changed);
  const outputFiles = readdirSync(size.output, { recursive: true }).filter((p) =>
    lstatSync(join(size.output, p)).isFile(),
  );
  assert.equal(outputFiles.length, changes.size);
  let before = 0,
    bytes = 0,
    copied = 0,
    verified = 0;
  const manifest = createHash('sha256');
  let previousBytes = 0;
  for (const [path, orig] of files) {
    const original = readFileSync(join(cwd, path));
    assert.equal(hash(original), orig.hash);
    before += original.length;
    const c = changes.get(path);
    const previous = reference?.gzip.get(path) ?? original.length;
    previousBytes += previous;
    if (reference) {
      const expected = reference.brotli.get(path) ?? original.length;
      assert.equal(!!c, expected < previous);
      if (c) {
        assert.equal(c.transferBefore, previous);
        assert.equal(c.after, expected);
      }
    }
    if (c) {
      assert.equal(c.codec, kind);
      assert.equal(c.before, original.length);
      assert.equal(c.sourceSha256, orig.hash);
      assert.equal(c.output, path + (kind === 'brotli' ? '.br' : '.gz'));
      const encoded = readFileSync(join(size.output, c.output));
      assert.ok(encoded.length < original.length);
      assert.equal(c.after, encoded.length);
      assert.equal(hash(encoded), c.outputSha256);
      const decode = kind === 'brotli' ? brotliDecompressSync : gunzipSync;
      const decoded = decode(encoded, { maxOutputLength: original.length });
      assert.ok(original.equals(decoded), 'Decoded bytes differ for ' + path);
      verified++;
      copied += encoded.length;
      bytes += encoded.length;
    } else bytes += previous;
    manifest.update(JSON.stringify([path, original.length, orig.hash, c?.after, c?.outputSha256]) + '\n');
  }
  assert.equal(verified, size.changed);
  assert.equal(size.files, files.size);
  assert.equal(size.bytes, before);
  assert.equal(size.after, bytes);
  assert.equal(size.savedBytes, previousBytes - bytes);
  if (reference) assert.equal(size.transferBaseline.bytes, previousBytes);
  assert.equal(size.storedAfter, before + copied);
  return {
    codec: kind,
    quality: kind === 'brotli' ? 6 : 9,
    verified,
    unchanged: files.size - verified,
    transferBytes: bytes,
    storedBytes: before + copied,
    manifestSha256: manifest.digest('hex'),
  };
}

async function main() {
  const { values } = parseArgs({ options: { fetch: { type: 'boolean' }, archive: { type: 'string' } } });
  const path = values.archive ? resolve(values.archive) : join(dir, 'data', archive);
  if (values.fetch && !existsSync(path)) {
    assert.equal(values.archive, undefined, 'Download only to target/feats/data');
    const req = await fetch(url, { signal: AbortSignal.timeout(120000) });
    assert.equal(req.status, 200);
    const bin = Buffer.from(await req.arrayBuffer());
    assert.equal(createHash('sha512').update(bin).digest('base64'), integrity);
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(path, bin, { flag: 'wx' });
  }
  assert.equal(
    createHash('sha512').update(readFileSync(path)).digest('base64'),
    integrity,
    'Wrong input archive',
  );
  const studies = join(dir, 'monaco-lab');
  mkdirSync(studies, { recursive: true });
  const lab = mkdtempSync(join(studies, 'study-'));
  const project = join(lab, 'source');
  mkdirSync(project);
  run('tar', ['-xf', path, '-C', project, artifact, 'package/package.json', 'package/LICENSE']);
  const pkg = JSON.parse(readFileSync(join(project, 'package/package.json')));
  assert.equal(pkg.name, 'monaco-editor');
  assert.equal(pkg.version, version);
  const files = inventory(project);
  const originalBytes = Array.from(files.values()).reduce((s, f) => s + f.bytes, 0);
  const env = { ...process.env, FAST_ANYTHING_HOME: join(lab, 'home') };
  const methods = {};
  const reference = {};
  for (const variant of ['gzip', 'brotli', 'mixed']) {
    const mixed = variant === 'mixed',
      kind = mixed ? 'brotli' : variant;
    const raw = run(
      process.execPath,
      [
        join(root, 'dist', 'cli.js'),
        'optimize',
        '--goal',
        'size',
        '--artifact',
        artifact,
        '--cwd',
        project,
        '--delivery',
        kind,
        ...(mixed ? ['--baseline-delivery', 'gzip'] : []),
        '--json',
      ],
      { env },
    );
    writeFileSync(join(lab, variant + '.json'), raw, { flag: 'wx' });
    const report = JSON.parse(raw);
    methods[variant] = checkDelivery(project, files, report, kind, mixed ? reference : undefined);
    if (!mixed)
      reference[kind] = new Map(
        JSON.parse(readFileSync(report.size.manifest, 'utf8')).changes.map((c) => [c.file, c.after]),
      );
    assert.deepEqual(inventory(project), files);
  }
  const result = {
    version,
    url,
    integrity: 'sha512-' + integrity,
    artifact,
    files: files.size,
    originalBytes,
    node: process.version,
    zlib: process.versions.zlib,
    brotli: process.versions.brotli,
    ...methods,
  };
  writeFileSync(join(lab, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(lab, result);
}
if (import.meta.main) await main();
