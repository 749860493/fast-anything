// Opt in with FAST_VSCODE_SOURCE pointing at a trusted, local VS Code tree.
// Normal tests neither require that checkout nor depend on a timing threshold.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { catalog, transform } from '../dist/ts/rewrites.js';
import { code, parseUnit } from '../dist/ts/syntax.js';

const root = process.env.FAST_VSCODE_SOURCE;
const read = (file) => readFileSync(join(root, file), 'utf8');

function sourcePair(file, name, rule, calls) {
  const before = read(file);
  const unit = parseUnit(file, before);
  const fn = unit.functions.find((f) => f.name === name);
  assert.ok(fn, name);
  const symbol = { file, name, line: fn.line };
  const entry = { symbol, known: true, calls };
  catalog({ hot: [entry], issues: [] }, root);
  const match = entry.rewrites?.find((r) => r.id === rule);
  assert.ok(match, name);
  const after = transform(before, symbol, match);
  assert.ok(after, name);
  assert.equal(transform(after.source, symbol, match), undefined);
  return [before, after.source];
}

function measure(context, label, before, after, inputs, checksum) {
  for (const input of inputs) assert.deepEqual(after(input), before(input));
  function run(fn, repeats) {
    let digest = 0;
    const start = performance.now();
    for (let i = 0; i < repeats; i++) for (const input of inputs) digest += checksum(fn(input));
    return { ms: performance.now() - start, digest };
  }
  let repeats = 1;
  for (;;) {
    const a = run(before, repeats);
    const b = run(after, repeats);
    assert.equal(a.digest, b.digest);
    if (Math.min(a.ms, b.ms) >= 20 || repeats >= 8192) break;
    repeats *= 2;
  }
  const times = [[], []];
  for (let round = 0; round < 12; round++) {
    const samples = [];
    for (const i of round % 2 ? [1, 0] : [0, 1]) {
      samples[i] = run([before, after][i], repeats);
      times[i].push(samples[i].ms);
    }
    assert.equal(samples[0].digest, samples[1].digest);
  }
  const [a, b] = times.map((list) => {
    list.sort((x, y) => x - y);
    return (list[5] + list[6]) / 2;
  });
  context.diagnostic(
    label +
      ', ' +
      inputs.length * repeats +
      ' calls per sample, 12 paired samples, median ' +
      a.toFixed(2) +
      ' ms -> ' +
      b.toFixed(2) +
      ' ms (' +
      (a / b).toFixed(2) +
      'x)',
  );
}

if (root)
  test('VS Code console and path utilities on unmodified source files', async (context) => {
    const dir = 'src/vs/base/common';
    const paths = readdirSync(join(root, dir))
      .filter((file) => file.endsWith('.ts'))
      .sort()
      .map((file) => dir + '/' + file);
    assert.ok(paths.length);
    const files = paths.map((path) => ({ command: 'cat ' + path, text: read(path) }));
    context.diagnostic(
      process.version +
        ', ' +
        files.length +
        ' files, ' +
        files.reduce((total, f) => total + Buffer.byteLength(f.text), 0) +
        ' bytes',
    );
    const consoleFile =
      'src/vs/workbench/contrib/terminalContrib/chatAgentTools/browser/tools/consoleCompactor/consoleCompactor.ts';
    const modules = await Promise.all(
      sourcePair(consoleFile, 'countLines', 'split-count', files.length).map((ts) => {
        const js = stripTypeScriptTypes(ts) + '\nexport { countLines };';
        return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
      }),
    );
    const [a, b] = modules;
    measure(
      context,
      'countLines',
      a.countLines,
      b.countLines,
      files.map((f) => f.text),
      (n) => n,
    );
    measure(
      context,
      'compact',
      (f) => a.compact(f.command, f.text),
      (f) => b.compact(f.command, f.text),
      files,
      (result) => result.original.lines + result.compacted.lines,
    );
    const utilFile = 'extensions/emmet/src/util.ts';
    const [original, candidate] = sourcePair(utilFile, 'getPathBaseName', 'split-suffix', paths.length).map(
      (text) => {
        const unit = parseUnit(utilFile, text);
        const fn = unit.functions.find((f) => f.name === 'getPathBaseName');
        return Function('"use strict"; return ' + stripTypeScriptTypes(code(unit, fn.path.node)))();
      },
    );
    measure(context, 'getPathBaseName', original, candidate, paths, (name) => name.length);
  });
