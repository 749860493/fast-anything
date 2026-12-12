// Apply only in the disposable Zod validation project, test the actual build, then restore.
import { join, resolve } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { Engine } from '../../dist/engine.js';
const path = resolve(process.argv[2] ?? 'target/case-zod'),
  session = process.argv[3];
const source = join(path, 'src/v4/core/util.ts');
assert.ok(
  existsSync(join(path, 'check-edges.mjs')) &&
    JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')).private,
);
const start = readFileSync(source);
const originalLibrary = readFileSync(
  new URL('../../node_modules/zod/src/v4/core/util.ts', import.meta.url),
);
assert.deepEqual(start, originalLibrary, 'Use an unmodified disposable copy of the installed Zod source.');
const engine = new Engine(path);
const npm = (...args) =>
  execFileSync(
    process.platform === 'win32' ? 'cmd.exe' : 'npm',
    process.platform === 'win32' ? ['/d', '/c', 'npm', ...args] : args,
    { cwd: path, windowsHide: true, stdio: 'inherit' },
  );
const verify = () => {
  npm('run', 'build');
  const result = execFileSync(process.execPath, ['bench.mjs'], { cwd: path, encoding: 'utf8' }).trim();
  execFileSync(process.execPath, ['check-edges.mjs'], { cwd: path });
  console.log('Result', result);
  return result;
};
const original = verify();
const review = await engine.execute('diff', { session });
assert.ok(review.winner && review.attempt?.id === review.winner);
assert.deepEqual(review.attempt.paths, ['src/v4/core/util.ts']);
assert.match(review.diff, /new Set/);
const res = await engine.execute('apply', { session });
try {
  assert.notDeepEqual(readFileSync(source), start);
  assert.equal(verify(), original);
  npm('test');
} finally {
  await engine.execute('undo', { session: res.session });
  assert.deepEqual(readFileSync(source), start);
  assert.equal(verify(), original);
  console.log('Restored original source bytes and rebuilt output');
}
