import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogPython, transformPython } from '../dist/python/index.js';

const root = mkdtempSync(join(tmpdir(), 'fa-matrix-'));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
// An empty working directory, so nothing from the fixtures can stand in for NumPy.
const sandbox = join(root, 'sandbox');
mkdirSync(sandbox);
const bounds = { cwd: sandbox, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 };
const find = (module) =>
  ['python', 'python3'].find(
    (exe) => spawnSync(exe, ['-I', '-B', '-c', 'import ' + module], bounds).status === 0,
  );
const python = find('ast');
const numpy = find('numpy');
const analyzed = (title, fn) => test(title, { skip: !python && 'requires Python' }, fn);
const executed = (title, fn) => test(title, { skip: !numpy && 'requires Python with NumPy' }, fn);
const checker = fileURLToPath(new URL('./fixtures/matrix-check.py', import.meta.url));

const base = `import numpy as np
def work(a, b, c):
    return a @ b @ c
`;
const reversed = base.replace('a @ b @ c', 'a @ (b @ c)');
const repeated = base.replace('a @ b @ c', 'a @ b @ a');

const measured = (symbol) => ({ symbol, sampled: true, known: true, self: 1 });
async function catalog(texts, project = root, file = (i) => 'case' + i + '.py') {
  const hot = texts.map((text, i) => {
    const line = text.split('\n').findIndex((row) => row.includes('def work(')) + 1;
    const symbol = { file: file(i), name: 'work', line };
    writeFileSync(join(project, symbol.file), text);
    return measured(symbol);
  });
  await catalogPython({ hot }, project);
  return hot;
}

async function rewrite(source) {
  const [hot] = await catalog([source]);
  assert.deepEqual(
    hot.rewrites?.map(({ id, line }) => [id, line]),
    [['python-matrix-chain', 3]],
  );
  const edited = await transformPython(source, hot.symbol, hot.rewrites[0]);
  assert.ok(edited && edited !== source);
  return { original: source, edited };
}

// Only these test sources are executed, by the test-only checker.
function run(mode, pairs) {
  const options = { ...bounds, input: JSON.stringify(pairs), encoding: 'utf8' };
  return JSON.parse(execFileSync(numpy, ['-I', '-B', checker, mode], options));
}

executed('seeded signed and unsigned overflow is exact in both parenthesizations', async () => {
  const left = await rewrite(base);
  const right = await rewrite(reversed);
  assert.match(left.edited, /\n {8}return a @ \(b @ c\)\n {4}else:\n {8}return a @ b @ c\n$/);
  assert.match(right.edited, /\n {8}return \(a @ b\) @ c\n {4}else:\n {8}return a @ \(b @ c\)\n$/);
  const counts = run('overflow', { left, right });
  for (const side of [counts.left, counts.right]) {
    assert.equal(side.alternate + side.original, 248);
    assert.ok(side.alternate > 0 && side.original > 0);
  }
});

executed('patterned, singular, noncommuting and repeated operands stay exact', async () => {
  const counts = run('patterned', {
    left: await rewrite(base),
    right: await rewrite(reversed),
    repeated: await rewrite(repeated),
  });
  assert.equal(counts.left.alternate + counts.left.original, 83);
  assert.equal(counts.right.alternate + counts.right.original, 81);
  assert.deepEqual(counts.repeated, { alternate: 1, original: 1 });
});

executed('other types, layouts, operators, errors and empty inputs keep the order', async () => {
  const counts = run('retained', { left: await rewrite(base), right: await rewrite(reversed) });
  // Three integer controls per side prove the instrumentation sees the rewrite.
  assert.deepEqual(counts.left, { alternate: 3, original: 51 });
  assert.deepEqual(counts.right, { alternate: 3, original: 51 });
});

analyzed('assignments keep local operands, BOM, CRLF and are not rewritten twice', async () => {
  const source =
    '\ufeff' +
    `import numpy
# 雪 ©
class Model:
    def work(self, a, b, c):
        x = a
        total = x @ b @ c
        return total
`.replaceAll('\n', '\r\n');
  const symbol = { file: 'model.py', name: 'Model.work', line: 4 };
  writeFileSync(join(root, symbol.file), source);
  const hot = measured(symbol);
  await catalogPython({ hot: [hot] }, root);
  const rule = hot.rewrites?.[0];
  assert.deepEqual([rule?.id, rule?.line], ['python-matrix-chain', 6]);
  const edited = await transformPython(source, symbol, rule);
  assert.ok(edited.startsWith(source.slice(0, source.indexOf('total = '))), edited);
  assert.ok(
    edited.endsWith(
      '):\r\n            total = x @ (b @ c)\r\n        else:\r\n' +
        '            total = x @ b @ c\r\n        return total\r\n',
    ),
    edited,
  );
  assert.match(edited, /type\(x\) is numpy\.ndarray/);
  assert.doesNotMatch(edited, /(?<!\r)\n/);
  assert.equal(await transformPython(source, symbol, { ...rule, line: 7 }), undefined);
  assert.equal(await transformPython(edited, symbol, rule), undefined);
});

analyzed('unsafe imports, bindings, scopes and operands are not rewritten', async () => {
  const swap = (from, to) => {
    assert.ok(base.includes(from), from);
    return base.replace(from, to);
  };
  const body = (lines) => swap('    return a @ b @ c', lines);
  const accepted = [
    base,
    swap('import numpy as np', 'import numpy'),
    body('    total = a @ b @ c\n    return total'),
    base + 'print(np.ndarray)\n',
  ];
  const declined = [
    // Missing, partial, conditional, duplicated or late import.
    swap('import numpy as np\n', ''),
    swap('import numpy as np', 'from numpy import ndarray'),
    swap('import numpy as np', 'import numpy.linalg'),
    swap('import numpy as np', 'import other as np'),
    swap('import numpy as np', 'if True:\n    import numpy as np'),
    swap('import numpy as np', 'import numpy as np\nimport numpy'),
    swap('import numpy as np\n', '') + 'import numpy as np\n',
    // Shadowed, rebound, mutated or escaping names.
    swap('(a, b, c)', '(a, b, c, np)'),
    body('    np = a\n    return a @ b @ c'),
    base + 'np = None\n',
    base + 'del np\n',
    base + 'def patch():\n    global np\n    np = None\n',
    base + 'np.ndarray = list\n',
    base + 'del np.ndarray\n',
    base + 'alias = np\n',
    base + 'np.__dict__.update(ndarray=list)\n',
    base + 'setattr(np, "ndarray", list)\n',
    base + 'globals()["np"] = None\n',
    base + 'import builtins\n',
    base + 'type = list\n',
    base + 'from utils import *\n',
    // Decorated, async, inline, multiline or commented.
    swap('def work', '@traced\ndef work'),
    swap('def work', 'async def work'),
    swap('(a, b, c):\n    return', '(a, b, c): return'),
    body('    return (a @ b\n            @ c)'),
    body('    return a @ b @ c  # keep'),
    body('    x = 1; return a @ b @ c'),
    // Operands with effects or uncertain bindings.
    body('    return make(a) @ b @ c'),
    body('    return a @ make() @ c'),
    body('    return a.T @ b @ c'),
    body('    return a @ b[0] @ c'),
    body('    return a @ b @ other'),
    body('    return consume(a @ b @ c)'),
    body('    del a\n    return a @ b @ c'),
    body('    import a\n    return a @ b @ c'),
    // Not a three-operand chain.
    body('    return a @ b'),
    body('    return a @ b @ c @ a'),
    body('    return (a @ b) @ (c @ a)'),
    // Frame access and nested scopes.
    body('    locals()\n    return a @ b @ c'),
    body('    later = lambda: a\n    return a @ b @ c'),
  ];
  const hot = await catalog([...accepted, ...declined]);
  accepted.forEach((source, i) => assert.equal(hot[i].rewrites?.[0]?.id, 'python-matrix-chain', source));
  declined.forEach((source, i) => assert.equal(hot[accepted.length + i].rewrites, undefined, source));
  // A forged selection cannot force an edit either.
  for (const source of [swap('def work', '@traced\ndef work'), base + 'np.ndarray = list\n']) {
    const line = source.split('\n').findIndex((row) => row.includes('return')) + 1;
    const symbol = { file: 'lib.py', name: 'work', line: line - 1 };
    assert.equal(
      await transformPython(source, symbol, { id: 'python-matrix-chain', line }),
      undefined,
      source,
    );
  }
});

analyzed('a local numpy module or package declines the catalog suggestion', async () => {
  const shadows = ['numpy.py', 'numpy/__init__.py', 'pkg/numpy.py', 'pkg/numpy/__init__.py'];
  for (const [i, shadow] of shadows.entries()) {
    const project = join(root, 'shadow' + i);
    mkdirSync(join(project, 'pkg'), { recursive: true });
    const suggestions = async () => (await catalog([base], project, () => 'pkg/lib.py'))[0].rewrites;
    assert.equal((await suggestions())?.[0]?.id, 'python-matrix-chain', shadow);
    mkdirSync(dirname(join(project, shadow)), { recursive: true });
    writeFileSync(join(project, shadow), 'raise AssertionError("never imported")\n');
    assert.equal(await suggestions(), undefined, shadow);
  }
});
