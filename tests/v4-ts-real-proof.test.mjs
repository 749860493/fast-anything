// Optional CLI proof in a temporary project. Only run it on a trusted local checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { code, parseUnit } from '../dist/ts/syntax.js';

const root = process.env.FAST_VSCODE_SOURCE;
if (root)
  test('the CLI profiles and verifies the VS Code Emmet basename helper', (context) => {
    const parent = fileURLToPath(new URL('../target/astra-autofix/', import.meta.url));
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, 'proof-'));
    context.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const project = join(dir, 'project');
    mkdirSync(project);
    const write = (file, content) => writeFileSync(join(project, file), content);

    const file = 'extensions/emmet/src/util.ts';
    const unit = parseUnit(file, readFileSync(join(root, file), 'utf8'));
    const fn = unit.functions.find((f) => f.name === 'getPathBaseName');
    assert.ok(fn);
    const original = 'export ' + code(unit, fn.path.node) + '\n';
    const paths = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
      .sort();
    assert.ok(paths.length);
    write('paths.json', JSON.stringify(paths));
    write('basename.ts', original);
    write('package.json', JSON.stringify({ name: 'split-suffix', private: true, type: 'module' }));
    const imports = `import { getPathBaseName } from './basename.ts';
import { readFileSync } from 'node:fs';
const paths = JSON.parse(readFileSync('paths.json', 'utf8'));
`;
    write(
      'report.ts',
      imports +
        `let total = 0;
for (let i = 0; i < 32; ++i) for (const path of paths) {
  const name = getPathBaseName(path);
  total = (Math.imul(total,31) + name.length + name.charCodeAt(0)) >>> 0;
}
console.log(total);
`,
    );
    write(
      'test.ts',
      imports +
        `import assert from 'node:assert/strict';
for (const path of [...paths, '', '/', '/a/', 'a/b', 'test/path/file.ts']) {
  assert.equal(getPathBaseName(path), path.slice(path.lastIndexOf('/') + 1));
}
`,
    );
    write(
      'fast.toml',
      `[[workload]]
name = "paths"
run = ["node", "report.ts"]
[checks]
test = ["node", "test.ts"]
[proof]
runs = 7
`,
    );

    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cli,
          '--json',
          '--cwd',
          project,
          'go',
          '--native',
          '--focus',
          'basename.ts::getPathBaseName',
          '--limit',
          '1',
          '--runs',
          '7',
        ],
        {
          windowsHide: true,
          encoding: 'utf8',
          env: { ...process.env, FAST_ANYTHING_HOME: join(dir, 'home'), TMP: dir, TEMP: dir, TMPDIR: dir },
        },
      ),
    );
    assert.equal(readFileSync(join(project, 'basename.ts'), 'utf8'), original);
    const [attempt] = result.attempts;
    assert.equal(attempt.choice.rewrite?.id, 'split-suffix');
    const { replay, timing, status, reason } = attempt.result;
    assert.ok(timing, reason);
    assert.ok(replay.recorded > 0 && replay.generated > 0);
    assert.ok(replay.mutants > 0 && replay.mutants === replay.caught);
    context.diagnostic(
      JSON.stringify({
        paths: paths.length,
        status,
        reason,
        replay,
        before: timing.before,
        after: timing.after,
        speedup: timing.speedup,
        low: timing.low,
        high: timing.high,
      }),
    );
  });
