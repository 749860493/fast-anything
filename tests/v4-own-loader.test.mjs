// A program with a module loader of its own, as test runners and component compilers have.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const skip = typeof registerHooks !== 'function' && 'Needs module.registerHooks';

// It reads and compiles the files itself and never asks the next loader, so hooks registered
// before it are not reached.
const loader = `import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
registerHooks({
  load(url, context, next) {
    if (url.endsWith('/sum.mjs'))
      return { format: 'module', source: readFileSync(fileURLToPath(url), 'utf8'), shortCircuit: true };
    if (url.endsWith('.sum'))
      return { format: 'module', source: readFileSync(fileURLToPath(url), 'utf8'), shortCircuit: true };
    return next(url, context);
  },
});
`;
const sum = `export function sum(values) {
  let total = 0;
  for (let i = 0; i < values.length; i++) total += values[i];
  return total;
}
`;
const faster = `export function sum(values) {
  let total = 0;
  for (const value of values) total += value;
  return total;
}
`;

// `needs` is an import only the loader can satisfy: without it the module cannot be loaded at all.
function project(t, file, needs = '') {
  const cwd = mkdtempSync(join(tmpdir(), 'fa-loader-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(cwd, 'loader.mjs'), loader);
  writeFileSync(join(cwd, file), needs + sum);
  writeFileSync(join(cwd, 'one.sum'), 'export const one = 1;\n');
  writeFileSync(
    join(cwd, 'main.mjs'),
    `import './loader.mjs';
const { sum } = await import('./${file}');
const values = Array.from({ length: 200000 }, (_, i) => i % 7);
let total = 0;
for (let round = 0; round < 100; round++) total += sum(values);
console.log(total);
`,
  );
  return cwd;
}

function fast(cwd, ...args) {
  const run = spawnSync(process.execPath, [cli, ...args, '--cwd', cwd, '--json'], {
    cwd,
    encoding: 'utf8',
    timeout: 240000,
  });
  return run;
}

// Scans, prepares a trial of `sum`, writes the edit into it and returns the session after verify.
function trial(cwd, file, needs = '') {
  const scan = spawnSync(process.execPath, [cli, 'scan', '--cwd', cwd, '--', 'node', 'main.mjs'], {
    cwd,
    encoding: 'utf8',
    timeout: 240000,
  });
  assert.equal(scan.status, 0, scan.stdout + scan.stderr);
  const prepared = fast(cwd, 'prepare', '--focus', file + '::sum');
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const edit = join(JSON.parse(prepared.stdout).workspace, file);
  writeFileSync(edit, needs + faster);
  const verified = fast(cwd, 'verify');
  const reply = JSON.parse(verified.stdout);
  const result = (reply.attempts?.at(-1) ?? reply.attempt)?.result ?? reply.result;
  assert.ok(result, verified.stdout + verified.stderr);
  return { result };
}

test('calls are recorded in a module another loader produced', { skip }, (t) => {
  const cwd = project(t, 'sum.mjs');
  const { result } = trial(cwd, 'sum.mjs');
  assert.equal(result.level, 'replay', JSON.stringify(result));
});

test('an original that cannot be loaded alone leaves the edit unjudged', { skip }, (t) => {
  const needs = "import { one } from './one.sum';\n";
  const cwd = project(t, 'sum.mjs', needs);
  const { result } = trial(cwd, 'sum.mjs', needs);
  assert.notEqual(result.status, 'rejected', result.reason);
});
