// Pin inputs before project code runs. Downloads are opt-in. Use only a fresh directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildSync } from 'esbuild';
import { readFileSync, mkdirSync, existsSync, writeFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve, dirname } from 'node:path';

export const root = resolve(import.meta.dirname, '../../..');
export const lab = join(root, 'target/histories-v4');
const cache = join(lab, 'source');
export const sources = JSON.parse(readFileSync(join(import.meta.dirname, 'sources.json'), 'utf8'));
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const json = (value) => JSON.stringify(value, null, 2) + '\n';
export const write = (dir, name, data) => {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { flag: 'wx' });
};
export const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir|lang|lc_all|home|userprofile|localappdata|appdata|programfiles|programfiles\(x86\)|programw6432|number_of_processors|processor_architecture)$/i.test(
      key,
    ),
  ),
);
Object.assign(env, {
  NO_COLOR: '1',
  CI: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  TZ: 'UTC',
  NODE_DISABLE_COMPILE_CACHE: '1',
});

function archiveURL(repo, sha, name, path) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  if (path === 'archive') return 'https://codeload.github.com/' + repo + '/tar.gz/' + sha;
  if (path === 'npm') return 'https://registry.npmjs.org/ms/-/' + name;
  return 'https://raw.githubusercontent.com/' + repo + '/' + sha + '/' + path;
}

export async function materialize(study, download = false) {
  for (const { sha, files } of [study.before, study.after]) {
    for (const [name, { path, sha256 }] of Object.entries(files)) {
      assert.equal(basename(name), name);
      const file = join(cache, name);
      if (!existsSync(file)) {
        assert.ok(download, 'Missing ' + name + '. Run the fetch step first.');
        const url = archiveURL(study.repo, sha, name, path);
        const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
        assert.equal(response.status, 200, url);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(hash(bytes), sha256, name);
        write(cache, name, bytes);
      }
      assert.equal(hash(readFileSync(file)), sha256, name);
    }
  }
}

const tar = (args) => execFileSync('tar', args, { env, windowsHide: true, maxBuffer: 16000000 });
function sourcesFor(study, part, dir) {
  const { sha, files } = study[part];
  const [main, node, dependency] = Object.keys(files);
  const input = join(cache, main);
  if (study.driver === 'zod') {
    const prefix = 'zod-' + sha + '/packages/zod/src/v4/';
    const selected = tar(['-tf', input])
      .toString()
      .split(/\r?\n/)
      .filter(
        (f) =>
          f.startsWith(prefix) &&
          /^(?:(?:core|classic|locales)\/)?[\w.-]+\.ts$/.test(f.slice(prefix.length)),
      );
    assert.ok(selected.length > 65 && selected.includes(prefix + 'index.ts'));
    const runtime = dir + '-source';
    mkdirSync(runtime);
    tar(['-xzf', input, '--strip-components=5', '-C', runtime, ...selected]);
    const actual = readdirSync(runtime, { recursive: true, withFileTypes: true });
    assert.equal(actual.filter((f) => f.isFile()).length, selected.length);
    assert.ok(actual.every((f) => f.isFile() || f.isDirectory()));
    assert.ok(existsSync(join(runtime, 'core', 'parse.ts')));
    buildSync({
      entryPoints: selected.map((file) => join(runtime, file.slice(prefix.length))),
      bundle: false,
      platform: 'node',
      format: 'esm',
      target: 'es2022',
      outbase: runtime,
      outdir: join(dir, 'runtime'),
      tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
    });
    return;
  }
  if (study.driver === 'debug') {
    write(dir, study.pr === 440 ? 'runtime/debug.js' : 'runtime/common.js', readFileSync(input));
    write(dir, 'runtime/node.js', readFileSync(join(cache, node)));
    write(dir, 'ms.cjs', tar(['-xOf', join(cache, dependency), 'package/index.js']));
    return;
  }
  const contents = readFileSync(input, 'utf8');
  if (study.driver === 'vscode') {
    const start = contents.indexOf('function fixBackspace(');
    const end = contents.indexOf('const BACKSPACE_CHARACTER', start);
    assert.ok(start > 0 && end > start);
    write(dir, 'subject.ts', contents.slice(start, end) + '\nexport {fixBackspace,fixCarriageReturn};\n');
    return;
  }
  assert.equal(study.driver, 'next');
  const body = contents.match(/^function deleteFromRequireCache\([\s\S]*?^}/m)?.[0];
  assert.ok(body && body.includes('delete require.cache['));
  const batch = body.includes('filePaths: string[]');
  assert.equal(batch, study.pr === 90625 && part === 'after');
  const adapter = [
    "import { realpathSync } from 'node:fs';",
    'const isError = (e:unknown) => e instanceof Error;',
    "export const originModules = Array.from({length:7},(_,i)=>'origin-'+i);",
    'export const cache=Object.create(null);',
    'const require={cache};',
    'export const batch=' + batch + ';',
  ];
  write(dir, 'subject.ts', adapter.join('\n') + '\n' + body + '\nexport {deleteFromRequireCache};\n');
  for (let i = 0; i < 32; i++) write(dir, 'files/' + i + '.js', '// Page ' + i + '\n');
}

export function project(study, part, dir) {
  mkdirSync(dir);
  const family = study.driver === 'debug' ? 'commonjs' : 'module';
  write(dir, 'package.json', json({ name: 'review-' + study.id, private: true, type: family }));
  write(dir, 'driver.mjs', readFileSync(join(import.meta.dirname, 'drivers', study.driver + '.mjs')));
  write(
    dir,
    'check.mjs',
    "import { test } from 'node:test';\ntest('Checks the public results',async()=>{process.argv[2]='test';await import('./driver.mjs')});\n",
  );
  sourcesFor(study, part, dir);
}
export const task = (mode) => ['node', '--expose-gc', 'driver.mjs', mode];
export const testCommand = ['node', '--expose-gc', '--test', 'check.mjs'];
export const modes = {
  zod: ['retain', 'flag', 'details'],
  vscode: ['progress'],
  next: ['refresh'],
  debug: ['create'],
};
export function policy(study, kind) {
  const limits = { time: 15, memory: 20 };
  if (study.driver === 'next' || study.driver === 'debug') limits.cpu = 25;
  const selected = kind === 'semantics' ? ['semantics'] : modes[study.driver];
  return {
    schema: 1,
    runs: 9,
    timeout: 30,
    test: testCommand,
    protect: ['driver.mjs', 'check.mjs', 'ms.cjs', 'files'],
    suggest: ['runtime', 'subject.ts'],
    workloads: selected.map((mode) => ({ id: mode, run: task(mode), maxIncreasePercent: limits })),
  };
}
