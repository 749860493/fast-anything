// Reproduce a compiled NodeNext package without modifying the installed dependency.
// The library sources and its Vitest suite are copied verbatim from the npm release.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../..', import.meta.url));
const { devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const source = join(root, 'node_modules', 'zod');
const path = resolve(
  process.argv.slice(2).find((a) => a !== '--no-install') ?? join(root, 'target', 'case-zod'),
);
const { version } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
if (existsSync(join(path, 'src')) || existsSync(join(path, 'package.json')))
  throw new Error('Choose a fresh folder for this benchmark.');
mkdirSync(path, { recursive: true });
const put = (file, text) =>
  writeFileSync(
    join(path, file),
    typeof text === 'string' ? text.trim() + '\n' : JSON.stringify(text, null, 2) + '\n',
    { flag: 'wx' },
  );
for (const p of ['src', 'LICENSE']) cpSync(join(source, p), join(path, p), { recursive: true });
const testFiles = [
  'enum',
  'literal',
  'object',
  'intersection',
  'record',
  'union',
  'discriminated-unions',
].map((f) => 'src/v4/classic/tests/' + f + '.test.ts');
for (const p of testFiles) if (!existsSync(join(path, p))) throw new Error('Missing ' + p);
put('package.json', {
  name: 'zod',
  version,
  type: 'module',
  private: true,
  exports: {
    '.': './dist/v4/index.js',
    './v4': './dist/v4/index.js',
    './v4/core': './dist/v4/core/index.js',
    './v4/mini': './dist/v4/mini/index.js',
    './v4/locales': './dist/v4/locales/index.js',
  },
  scripts: {
    build: 'tsc -p tsconfig.json',
    test: 'vitest run --maxWorkers=2 ' + testFiles.join(' '),
    bench: 'node bench.mjs',
  },
  devDependencies: {
    typescript: devDependencies.typescript,
    vitest: '5.1.2',
    '@types/node': devDependencies['@types/node'],
  },
});
put('tsconfig.json', {
  compilerOptions: {
    module: 'NodeNext',
    target: 'ES2023',
    strict: true,
    skipLibCheck: true,
    rootDir: 'src',
    outDir: 'dist',
    sourceMap: true,
    noEmitOnError: true,
  },
  include: ['src/v4/**/*.ts'],
  exclude: ['**/tests/**', '**/benchmarks/**'],
});
put('.gitignore', 'node_modules/\ndist/\ncoverage/\n*.tsbuildinfo');
put(
  'bench.mjs',
  `
import * as z from 'zod/v4'
// Numeric enum objects include the reverse mapping emitted by the TS compiler.
// The workload constructs schemas and exercises public validation of both names and numbers.
function catalog(size, group) {
 const entries = {}
 for (let i=0; i<size; i++) {
   const key = 'STATUS_' + group + '_' + i
   entries[key]=i
   entries[i]=key
 }
 return entries
}
const data=[128, 512, 2048, 4096].map(catalog)
let checksum=0
for(let round=0; round<32; round++){
 for(const entries of data){
  const schema=z.enum(entries)
  for(const value of [0,11,127,254,1024,3100,'STATUS_0_0',-1]) {
   checksum=(checksum*31+Number(schema.safeParse(value).success))>>>0
  }
 }
}
console.log(JSON.stringify({schemas:128,checksum}))
`,
);
put(
  'check-edges.mjs',
  `
import assert from 'node:assert/strict'
import {getEnumValues} from './dist/v4/core/util.js'
for (const input of [
 {}, { A: 1, 1: 'A', B: 2, 2: 'B' }, { Zero: -0, '0': 'Zero' },
 { Bad: NaN, NaN: 'key', Infinity: 'inf', Big: Infinity }, { a:'red', b:'red', c:'blue' }
]) {
 const numbers=Object.values(input).filter(v=>typeof v==='number')
 const expected=Object.entries(input).filter(([k])=>numbers.indexOf(+k)===-1).map(([,v])=>v)
 assert.deepEqual(getEnumValues(input),expected)
}
`,
);
put(
  'fast.toml',
  `
[project]
languages = ["typescript"]
include = ["src/v4/**"]
exclude = ["**/tests/**", "bench.mjs"]

[[workload]]
name = "schemas"
run = ["node", "bench.mjs"]
timeout = "90s"

[checks]
build = ["npm", "run", "build"]
test = ["npm", "test"]
[[checks.extra]]
name = "numeric edge cases"
run = ["node", "check-edges.mjs"]

[proof]
runs = 5
fuzz = 16
planted_bugs = 3
[capture]
limit = 24
`,
);
console.log('Zod', version, 'lab:', path);
if (!process.argv.includes('--no-install')) {
  const args = ['install', '--ignore-scripts', '--no-fund', '--no-audit'];
  if (process.platform === 'win32')
    execFileSync('cmd.exe', ['/d', '/c', 'npm', ...args], {
      cwd: path,
      stdio: 'inherit',
      windowsHide: true,
    });
  else execFileSync('npm', args, { cwd: path, stdio: 'inherit' });
}
