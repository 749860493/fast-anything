import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  existsSync,
  symlinkSync,
} from 'node:fs';
import { mapEmitted } from '../dist/ts/emitted.js';
import { Engine } from '../dist/engine.js';
import { Vault } from '../dist/workspace.js';
const tmp = mkdtempSync(join(tmpdir(), 'generated js è-'));
process.env.FAST_ANYTHING_HOME = join(tmp, 'state');
test.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
const put = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text));
};
const src = 'export function active(items: readonly string[]) { return items.length }\n';
const ref = { name: 'active', file: 'dist/index.js', line: 1 };
function fixture(name, source = src) {
  const root = join(tmp, name);
  put(join(root, 'tsconfig.json'), {
    compilerOptions: {
      module: 'NodeNext',
      target: 'ES2023',
      rootDir: 'src',
      outDir: 'dist',
      sourceMap: true,
      inlineSources: true,
      strict: true,
      types: [],
      skipLibCheck: true,
      noEmitOnError: true,
    },
    include: ['src/**/*.ts'],
  });
  put(join(root, '.gitignore'), 'dist/\nnode_modules/\n');
  put(join(root, 'src/index.ts'), source);
  put(join(root, 'package.json'), {
    name: 'compiled-app',
    private: true,
    type: 'module',
    scripts: { build: 'tsc -p tsconfig.json', bench: 'node dist/report.js', test: 'node test.js' },
  });
  return root;
}
function mapped(base) {
  const scan = {
    level: 'replay',
    built: true,
    hot: [{ symbol: { ...ref }, known: true }],
    issues: [{ targets: [{ ...ref }] }],
    notes: [],
  };
  mapEmitted(scan, base);
  return { hot: scan.hot[0], issue: scan.issues[0].targets[0], notes: scan.notes };
}
test('inline and external maps resolve the source. Conflicting or remote maps never authorize an edit', async () => {
  const { base } = await new Vault(fixture('map')).snapshot();
  const out = join(base, ref.file);
  const source = {
    version: 3,
    file: 'index.js',
    sources: ['../src/index.ts'],
    sourcesContent: [src],
    names: [],
    mappings: 'AAAA',
  };
  const emit = (url) =>
    put(out, 'export function active(items) {return items.length}\n//# sourceMappingURL=' + url + '\n');
  const inline = (map) =>
    'data:application/json;charset=utf-8;base64,' + Buffer.from(JSON.stringify(map)).toString('base64');
  emit(inline(source));
  const local = mapped(base);
  assert.equal(local.hot.mapping, 'sourcemap');
  assert.equal(local.hot.symbol.file, 'src/index.ts');
  assert.deepEqual(local.issue, local.hot.symbol);
  assert.deepEqual(local.hot.runtime, ref);
  emit('index.js.map');
  put(out + '.map', source);
  assert.equal(mapped(base).hot.mapping, 'sourcemap');
  for (const url of [
    'https://invalid.example/map',
    'missing.map',
    inline({ ...source, sourcesContent: ['export function active() { return false }'] }),
    inline({ ...source, sources: ['../../outside.ts'] }),
    inline({ ...source, sources: ['../src/missing.ts'] }),
    'data:application/json;base64,e30=',
  ]) {
    emit(url);
    assert.equal(mapped(base).hot.known, false, url);
  }
});
test('unambiguous outDir fallback needs a unique tracked TypeScript module and function', async () => {
  const { base } = await new Vault(fixture('fallback')).snapshot();
  put(join(base, ref.file), 'export function active(items){return items.length}');
  assert.equal(mapped(base).hot.mapping, 'tsconfig');
  const duplicate = fixture('duplicate');
  put(join(duplicate, 'src/index.tsx'), src);
  const second = await new Vault(duplicate).snapshot();
  put(join(second.base, ref.file), 'export function active(items){return items.length}');
  assert.equal(mapped(second.base).hot.known, false);
  const two = fixture('two', src + '\n' + src);
  const third = await new Vault(two).snapshot();
  put(join(third.base, ref.file), 'export function active(items){return items.length}');
  assert.equal(mapped(third.base).hot.known, false);
});
test('a NodeNext build with no dist at scan time edits only TS and replays the emitted JS', async () => {
  const code = `export function active(items: readonly string[], visible: readonly string[]) {
  return items.filter(item => visible.includes(item));
}
`;
  const root = fixture('no prebuilt outputs', code);
  put(
    join(root, 'src/report.ts'),
    `import {active} from './index.js'
 const values=Array.from({length:3600},(_,i)=>'id-'+(i*47%4200))
 const visible=values.slice(0,2000)
 let n=0
 for(let i=0;i<30;i++)n+=active(values,visible.slice(i%3)).length
 console.log(n)
 `,
  );
  put(
    join(root, 'test.js'),
    `import {active} from './dist/index.js'
 import assert from 'node:assert/strict'
 assert.deepEqual(active(['a','b','a'],['a']),['a','a'])
 `,
  );
  mkdirSync(join(root, 'node_modules'));
  for (const name of ['typescript', '@typescript', '.bin']) {
    const dir = resolve('node_modules', name);
    if (existsSync(dir))
      symlinkSync(dir, join(root, 'node_modules', name), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const e = new Engine(root);
  const run = await e.execute('go', { mode: 'native', script: 'bench', runs: 3, limit: 1 });
  const trial = run.attempts[0];
  assert.equal(run.scan.built, true);
  assert.equal(trial.focus.file, 'src/index.ts');
  assert.equal(trial.runtime.file, 'dist/index.js');
  assert.equal(run.scan.hot.find((h) => h.symbol.name === 'active').mapping, 'sourcemap');
  assert.deepEqual(trial.paths, ['src/index.ts']);
  assert.ok(trial.result.timing, trial.result.reason);
  assert.deepEqual(trial.result.checks, ['build', 'test']);
  assert.equal(trial.result.replay.targets[0].source, 'src/index.ts::active');
  assert.equal(trial.result.replay.targets[0].runtime, 'dist/index.js::active');
  assert.equal(readFileSync(join(root, 'src/index.ts'), 'utf8'), code);
  assert.ok(!existsSync(join(root, 'dist')));
});
