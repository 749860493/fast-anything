// Install the release exactly as npm will deliver it on this system, then run the package smoke test.
//   node scripts/qa/installed-smoke.mjs target/npm
// The folder comes from `node scripts/publish.mjs VERSION DIST --assemble`. The CLI archive carries no
// binaries, so a pass here proves the worker is found in the package for this platform.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = resolve(process.argv[2] ?? 'target/npm');
const names = ['fast-anything', 'fast-anything-' + process.platform + '-' + process.arch];
for (const name of names) assert.ok(existsSync(join(out, name, 'package.json')), 'missing package ' + name);
assert.ok(!existsSync(join(out, 'fast-anything', 'bin')), 'the CLI package must not carry binaries');
const temp = mkdtempSync(join(tmpdir(), 'fast-anything-release-'));
const pack = (name) => {
  const to = join(temp, name);
  mkdirSync(to);
  const args = ['pack', '--ignore-scripts', '--silent', '--pack-destination', to];
  const options = { cwd: join(out, name), encoding: 'utf8', windowsHide: true };
  if (process.platform === 'win32') execFileSync('cmd.exe', ['/d', '/c', 'npm', ...args], options);
  else execFileSync('npm', args, options);
  const [file] = readdirSync(to);
  assert.ok(file?.endsWith('.tgz'), 'npm pack wrote no archive for ' + name);
  return join(to, file);
};
try {
  const smoke = fileURLToPath(new URL('./package-smoke.mjs', import.meta.url));
  execFileSync(process.execPath, [smoke, ...names.map(pack)], { stdio: 'inherit' });
} finally {
  rmSync(temp, { force: true, recursive: true, maxRetries: 5 });
}
