import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../../..');
const lab = join(root, 'target', 'feats', 'leak-lab');
const cache = join(lab, 'downloads');
const upstream = 'https://raw.githubusercontent.com/debug-js/debug/';
const parent = '49075c305b73c42d851330d0a0cf08083e4ce417';
const fix = '2b49ba575c21d510c0f4e6fae381705d36378309';
const before = '80ef62a3af4df95250d77d64edfc3d0e1667e7e8';
const after = '3f56313c1e4a0d59c1054fb9b10026b6903bfba7';
const registry = 'https://registry.npmjs.org/';
const assets = [
  [
    'debug-4.2.0.tgz',
    registry + 'debug/-/debug-4.2.0.tgz',
    'IX2ncY78vDTjZMFUdmsvIRFY2Cf4FnD0wRs+nQwJU8Lu99/tPFdb0VybiiMTPe3I6rQmwsqQqRBvxU+bZ/I8sg==',
  ],
  [
    'debug-4.3.0.tgz',
    registry + 'debug/-/debug-4.3.0.tgz',
    'jjO6JD2rKfiZQnBoRzhRTbXjHLGLfH+UtGkWLc/UXAh/rzZMyjbgn0NcfFpqT8nd1kTtFnDiJcrIFkq4UKeJVg==',
  ],
  [
    'ms-2.1.2.tgz',
    registry + 'ms/-/ms-2.1.2.tgz',
    'sGkPx+VjMtmA6MX27oA4FBFELFCZZ4S4XqeGOXCv68tT+jb3vk/RyaKWP0PTKyWtmLSM0b+adUTEvbs1PEaH2w==',
  ],
  [
    'test.js',
    upstream + after + '/test.js',
    '9f7e3cb2fbf4ae214110c7e83fee9f6d217b0e73a1fd930403a6d6353c2418a9',
  ],
  [
    'parent.js',
    upstream + parent + '/src/common.js',
    'ed7d0ab9a7adb31ee2921b8a289efd7febd07b4189d55f2976f52a210969224d',
  ],
  [
    'fix.js',
    upstream + fix + '/src/common.js',
    'dac4dcab20de1ef1b7730642f9f2fe52bc2912dd742de372635dbdcb75913af5',
  ],
];

setPriority(0, constants.priority.PRIORITY_LOW);
const option = process.argv[2];
assert.ok([undefined, '--fetch', '--http'].includes(option) && process.argv.length <= 3);
mkdirSync(cache, { recursive: true });
for (const [file, url, expected] of assets) {
  const path = join(cache, file);
  let bytes;
  if (option === '--fetch') {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200, url);
    bytes = Buffer.from(await response.arrayBuffer());
  } else bytes = readFileSync(path);
  const npm = file.endsWith('.tgz');
  const hash = createHash(npm ? 'sha512' : 'sha256')
    .update(bytes)
    .digest(npm ? 'base64' : 'hex');
  assert.equal(hash, expected, file);
  if (option === '--fetch') writeFileSync(path, bytes);
}
if (option === '--fetch') {
  console.log('Verified six pinned downloads. Rerun without --fetch for the offline comparison.');
  process.exit(0);
}

const dir = mkdtempSync(join(lab, 'run-'));
const env = { FAST_ANYTHING_HOME: join(dir, 'home'), TEMP: dir, TMP: dir, TMPDIR: dir };
for (const [k, v] of Object.entries(process.env)) {
  if (/^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|SystemDrive|LANG|LC_ALL)$/i.test(k)) env[k] = v;
}
const run = (cwd, command, args, allowed = [0]) => {
  const r = spawnSync(command, args, { cwd, env, timeout: 150000, windowsHide: true, encoding: 'utf8' });
  if (r.error) throw r.error;
  assert.ok(allowed.includes(r.status), r.stderr + r.stdout);
  return r;
};
const unpack = (folder, file) => {
  mkdirSync(folder, { recursive: true });
  run(folder, 'tar', ['-xzf', join(cache, file), '--strip-components=1']);
};
const http = option === '--http';
const expected = 'shipping:request:off';
const iterations = 500;
const rows = [];
const variants = [
  ['4.2.0', '4.2.0', before],
  ['4.3.0', '4.3.0', after],
  ...(http
    ? []
    : [
        ['parent', '4.2.0', parent],
        ['fix', '4.2.0', fix],
      ]),
];
for (const [name, version, commit] of variants) {
  const cwd = join(dir, name);
  const path = (...p) => join(cwd, ...p);
  const write = (file, data) => writeFileSync(path(file), JSON.stringify(data, null, 2) + '\n');
  unpack(cwd, 'debug-' + version + '.tgz');
  unpack(path('node_modules', 'ms'), 'ms-2.1.2.tgz');
  const pkg = JSON.parse(readFileSync(path('package.json'), 'utf8'));
  assert.equal(pkg.version, version);
  assert.equal(pkg.dependencies.ms, '2.1.2');
  if (name !== version) {
    // Both commits share the same package metadata and companion files
    // as 4.2.0. Validate those files against their upstream Git blob IDs.
    for (const [file, id] of Object.entries({
      'package.json': 'c270ca0e51f0a34db6f0b2665345296bec71b7d9',
      'src/index.js': 'bf4c57f259df2e16761b45e2636db307c89ba419',
      'src/node.js': '5e1f1541a0559331eb48a48b4f2342c6b2d2b515',
      'src/browser.js': 'ac3f7e1339b9852e42b502eb0c049a32c455c5b0',
    })) {
      const buf = readFileSync(path(file));
      assert.equal(
        createHash('sha1')
          .update('blob ' + buf.length + '\0')
          .update(buf)
          .digest('hex'),
        id,
        file,
      );
    }
    copyFileSync(join(cache, name + '.js'), path('src', 'common.js'));
  }
  // Same upstream behavior suite on all variants. It includes the PR's
  // re-enable test. It does not assert anything about retained bytes.
  copyFileSync(join(cache, 'test.js'), path('test.js'));
  copyFileSync(join(import.meta.dirname, 'operation.cjs'), path('operation.cjs'));
  const suite = run(cwd, process.execPath, [
    '--test-reporter=tap',
    '-e',
    "const {describe,it}=require('node:test');Object.assign(global,{describe,it});require('./test.js')",
  ]);
  assert.match(suite.stdout, /^# pass 14$/m);
  // Supplemental liveness observation in a separate process, outside V4.
  const alive = JSON.parse(
    run(cwd, process.execPath, [
      '--expose-gc',
      '-e',
      `
    const debug=require('./');
    debug.disable();
    const refs=Array.from({length:500},()=>{
      const log=debug('shipping:request');
      log('shipping request');
      return new WeakRef(log);
    });
    (async()=>{
      for(let i=0;i<4;i++){ await new Promise(setImmediate); global.gc(); }
      console.log(refs.filter(ref=>ref.deref() !== undefined).length);
    })();
  `,
    ]).stdout,
  );
  writeFileSync(join(dir, name + '-tests.txt'), suite.stdout);
  const op = run(cwd, process.execPath, ['-e', "console.log(require('./operation.cjs').handle())"]);
  assert.equal(op.stdout.trim(), expected);
  assert.equal(op.stderr, '');
  const cli = [join(root, 'dist', 'cli.js'), 'leaks', '--json', '--cwd', cwd];
  if (http) {
    write('fast-service.json', {
      start: ['node', 'operation.cjs'],
      warmup: 0,
      iterations,
      requests: [{ name: 'shipping', path: '/shipping', expect: { text: expected } }],
    });
    cli.push('--scenario', 'fast-service.json');
  } else {
    write('fast-leaks.json', { file: 'operation.cjs', name: 'handle', inputs: [[]], iterations });
  }
  const r = run(cwd, process.execPath, cli, [0, 3]);
  const { leaks } = JSON.parse(r.stdout);
  writeFileSync(join(dir, name + '-cli.json'), r.stdout);
  assert.equal(leaks.mode, http ? 'service' : 'function');
  assert.equal(leaks.callsPerBatch, iterations);
  assert.equal(leaks.passes.length, 2);
  assert.equal(r.status, leaks.status === 'stable' ? 0 : 3);
  const row = {
    name,
    commit,
    testsPassed: 14,
    aliveOf500: alive,
    status: leaks.status,
    bytesPerCall: leaks.bytesPerCall,
    growthBytes: leaks.growthBytes,
    sites: leaks.sites,
    passes: leaks.passes.map((p) => ({
      status: p.status,
      trendBytes: p.trendBytes,
      noiseBytes: p.noiseBytes,
      growthBytes: p.growthBytes,
      bytesPerCall: p.bytesPerCall,
      bytes: p.checkpoints.map((c) => c.bytes),
    })),
  };
  rows.push(row);
  console.log(JSON.stringify(row));
}
const summary = {
  fastAnything: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  mode: http ? 'service' : 'function',
  iterations,
  expected,
  rows,
};
writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log('Saved in', dir);
