// Check the selected TypeScript module and its imports, using the project's
// source declarations and a fixed compiler from this checkout. Only temporary
// declaration files are emitted. The source and measured trial stay read-only.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execute, hash, repo } from './checkout.mjs';

export function checkTypes({ area, base, candidate, file, vue }) {
  const ts = join(repo, 'node_modules', 'typescript');
  const compiler = JSON.parse(readFileSync(join(ts, 'package.json'), 'utf8')).version;
  const compilerOptions = {
    module: vue ? 'esnext' : 'nodenext',
    moduleResolution: vue ? 'bundler' : 'nodenext',
    target: vue ? 'es2016' : 'es2020',
    lib: vue ? ['es2016', 'dom'] : ['es2020', 'dom'],
    strict: true,
    isolatedModules: true,
    noUnusedLocals: true,
    types: [],
    noEmitOnError: true,
    declaration: true,
    emitDeclarationOnly: true,
    skipLibCheck: true,
    ...(vue
      ? { isolatedDeclarations: true, useDefineForClassFields: false }
      : { noImplicitReturns: true, exactOptionalPropertyTypes: true, customConditions: ['@zod/source'] }),
  };
  const entrypoints = vue ? ['packages/global.d.ts', file] : [file];
  const check = (name, root) => {
    const dest = join(area, 'types-' + name);
    const config = join(area, 'tsconfig.' + name + '.json');
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: { ...compilerOptions, rootDir: root, outDir: dest },
        files: entrypoints.map((path) => join(root, path)),
      }),
    );
    const r = execute(process.execPath, [join(ts, 'bin', 'tsc'), '-p', config, '--pretty', 'false'], area, {
      GOMAXPROCS: '2',
    });
    if (!r.ok) throw Error('TypeScript failed for ' + name + ' · ' + (r.out || r.error).slice(0, 800));
    const files = readdirSync(dest, { recursive: true })
      .map((path) => path.replaceAll('\\', '/'))
      .filter((path) => path.endsWith('.d.ts'))
      .sort();
    assert.ok(files.includes(file.replace(/\.ts$/, '.d.ts')));
    const outputs = files.map((path) => [path, hash(readFileSync(join(dest, path)))]);
    return { files: files.length, sha256: hash(JSON.stringify(outputs)) };
  };
  const original = check('original', base),
    trial = check('candidate', candidate);
  assert.deepEqual(trial, original, 'TypeScript declarations changed');
  return { compiler, entrypoints, compilerOptions, original, candidate: trial };
}
