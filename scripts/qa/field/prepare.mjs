// Construct disposable, deterministic review commits without editing or installing into any upstream repo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { env, hash, json, root, write } from '../history/fixtures.mjs';

export const here = import.meta.dirname;
export const lab = join(root, 'target/field-v4');
const input = join(lab, 'inputs');
export const pins = JSON.parse(readFileSync(join(here, 'pins.json')));
export const names = Object.keys(pins.projects);

function git(dir, args, data) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Local review',
      '-c',
      'user.email=local@checks.invalid',
      '-c',
      'core.hooksPath=' + env.GIT_CONFIG_GLOBAL,
      '-c',
      'core.autocrlf=false',
      '-c',
      'gc.auto=0',
      '-c',
      'core.filemode=false',
      ...args,
    ],
    {
      cwd: dir,
      input: data,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 90000,
      maxBuffer: 4 * 1024 * 1024,
    },
  ).trim();
}
function verifyTree(dir, sha, tree) {
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(git(dir, ['rev-parse', sha + '^{tree}']), tree);
  for (const entry of git(dir, ['ls-tree', '-r', '-z', sha]).split('\0').filter(Boolean))
    assert.match(entry, /^100(?:644|755) blob [0-9a-f]{40}\t[^\r\n]+$/);
}
const lockFile = join(input, 'vscode.lock.json');
const readLock = () => {
  const blob = readFileSync(lockFile);
  assert.equal(hash(blob), pins.lock.sha256);
  return blob;
};
function source(name) {
  return join(input, name + '.git');
}
function fetchObjects(dir, url, shas) {
  git(dir, ['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', url, ...shas]);
}

export async function fetchInputs(selected) {
  mkdirSync(input, { recursive: true });
  for (const name of selected) {
    const { repo, before, after, trees } = pins.projects[name];
    const dir = source(name);
    if (!existsSync(dir)) {
      mkdirSync(dir);
      git(dir, ['init', '--bare', '-q', '--template=']);
    }
    for (const [i, sha] of [before, after].entries()) {
      try {
        verifyTree(dir, sha, trees[i]);
      } catch {
        fetchObjects(dir, 'https://github.com/' + repo + '.git', [sha]);
        verifyTree(dir, sha, trees[i]);
      }
      git(dir, ['update-ref', 'refs/heads/pinned-' + i, sha]);
    }
  }
  if (selected.some((n) => n !== 'shrink')) {
    if (!existsSync(lockFile)) {
      const { repo, commit, sha256 } = pins.lock;
      const response = await fetch(
        'https://raw.githubusercontent.com/' + repo + '/' + commit + '/package-lock.json',
        { signal: AbortSignal.timeout(60000) },
      );
      assert.ok(response.ok);
      const data = Buffer.from(await response.arrayBuffer());
      assert.equal(hash(data), sha256);
      write(input, 'vscode.lock.json', data);
    }
    readLock();
  }
  if (selected.includes('shrink')) verifyTree(root, pins.corpus.commit, pins.corpus.tree);
}

const commands = {
  semver: ['node', 'field-semver.cjs'],
  attrs: ['python', '-I', '-S', '-B', 'field-attrs.py'],
  shrink: ['node', 'field-shrink.mjs'],
};
const modes = { semver: ['resolved', 'requests'], attrs: ['convert'], shrink: ['scan'] };
// Check the noisy short request case with ten times as much parser work.
// Keep this driver identical on both sides, with the same test and budgets.
export function driverBytes(name, variant) {
  const file = commands[name].find((v) => v.startsWith('field-'));
  const bytes = readFileSync(join(here, 'drivers', file.slice(6)));
  if (!variant.startsWith('long-')) return bytes;
  assert.equal(name, 'semver');
  const marker = "mode === 'requests' ? 180 : 1";
  const text = bytes.toString('utf8');
  assert.equal(text.split(marker).length, 2);
  return Buffer.from(text.replace(marker, "mode === 'requests' ? 1800 : 1"));
}
export function policy(name, kind) {
  const cmd = commands[name];
  const tasks = kind.startsWith('long-')
    ? ['requests']
    : kind === 'behavior'
      ? ['whitespace']
      : kind === 'strict'
        ? ['strict']
        : modes[name];
  return {
    schema: 1,
    project: '.',
    runs: 9,
    timeout: name === 'shrink' ? 180 : 45,
    ...(name === 'shrink' ? { build: ['cargo', 'build', '--release', '--frozen'] } : {}),
    test: [...cmd, 'test'],
    protect: [name === 'shrink' ? 'field-source' : 'field-lock.json'],
    workloads: tasks.map((mode) => ({
      id: name + '-' + mode,
      run: [...cmd, mode],
      maxIncreasePercent: { time: 15, memory: 20, cpu: 25 },
    })),
  };
}

// An independently written follow-up for this study. No upstream checkout is edited.
// A version may start with a digit, 'v', '=' or whitespace. Keep the original
// constructor and options behavior for every possible match and explicit option.
export function followUp(input, refined = false) {
  const marker = '  try {\n    return new SemVer(version, options)';
  assert.equal(input.split(marker).length, 2);
  if (refined) {
    // Default SemVer grammar requires a numeric major.minor.patch core.
    // The constructor still handles suffixes, sizes and all explicit options.
    const start = 'const parse =';
    assert.equal(input.split(start).length, 2);
    return input
      .replace(start, 'const versionPrefix = /^\\s*v?\\d+\\.\\d+\\.\\d/\n' + start)
      .replace(
        marker,
        [
          '  // Reject partial versions and ranges before constructing a SemVer.',
          '  if (options === undefined && !versionPrefix.test(version)) {',
          '    return null',
          '  }',
          '',
          marker,
        ].join('\n'),
      );
  }
  return input.replace(
    marker,
    [
      '  // Skip constructor exceptions for range operators and names.',
      '  if (options === undefined && /^[^0-9v=\\s]/.test(version)) {',
      '    return null',
      '  }',
      '',
      marker,
    ].join('\n'),
  );
}

export function prepare(parent, name, variant) {
  const kind = variant.replace(/^(?:long-)?(?:refined-)?/, '');
  const spec = pins.projects[name];
  const { before, after, trees, freeze } = spec;
  const dir = join(parent, name + '-' + variant);
  mkdirSync(dir);
  const run = (...args) => git(dir, args);
  run('init', '--template=', '-q', '-b', 'baseline');
  fetchObjects(dir, source(name), [before, after]);
  verifyTree(dir, before, trees[0]);
  verifyTree(dir, after, trees[1]);
  if (name === 'shrink') {
    fetchObjects(dir, root, [pins.corpus.commit]);
    verifyTree(dir, pins.corpus.commit, pins.corpus.tree);
  }
  const plan = policy(name, variant);
  const file = commands[name].find((v) => v.startsWith('field-'));
  const driver = driverBytes(name, variant);
  const add = (path, bytes) => {
    const oid = git(dir, ['hash-object', '-w', '--stdin'], bytes);
    run('update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + path);
  };
  const make = (ref, parentCommit) => {
    run('read-tree', ref);
    if (kind !== 'as-submitted' && freeze.length && ref === before) {
      // Hold the newer tests or dependency declarations fixed on both sides.
      run('restore', '--staged', '--source=' + after, '--', ...freeze);
    }
    add('.github/fast-anything.json', json(plan));
    add(file, driver);
    if (name === 'shrink') run('read-tree', '--prefix=field-source/', pins.corpus.commit);
    else add('field-lock.json', readLock());
    if (parentCommit && kind === 'control') add('FIELD.md', 'Unchanged implementation.\n');
    if (parentCommit && (kind === 'repair' || kind === 'recheck')) {
      assert.equal(name, 'semver');
      const path = 'functions/parse.js';
      const original = run('show', after + ':' + path) + '\n';
      assert.equal(git(dir, ['hash-object', '--stdin'], original), run('rev-parse', after + ':' + path));
      add(path, followUp(original, variant.includes('refined-')));
    }
    return run('commit-tree', run('write-tree'), ...(parentCommit ? ['-p', parentCommit] : []), '-m', ref);
  };
  const base = make(kind === 'repair' ? after : before);
  const head = make(kind === 'control' ? before : after, base);
  run('update-ref', 'refs/heads/baseline', base);
  run('update-ref', 'refs/heads/submitted', head);
  run('read-tree', base);
  run('checkout-index', '--all', '--index');
  const changed = run('diff', '--name-only', base, head).split('\n');
  if (kind === 'control') assert.deepEqual(changed, ['FIELD.md']);
  else if (kind === 'as-submitted')
    assert.deepEqual(changed, run('diff', '--name-only', before, after).split('\n'));
  else
    assert.deepEqual(
      changed.filter((f) => !f.startsWith('changelog.d/')),
      spec.source,
    );
  assert.equal(run('status', '--porcelain'), '');
  assert.equal(run('remote'), '');
  const patch =
    kind === 'repair' || kind === 'recheck'
      ? run('diff', '--full-index', '--no-ext-diff', base, head, '--', 'functions/parse.js') + '\n'
      : undefined;
  return {
    dir,
    base,
    head,
    plan,
    changed,
    driverHash: hash(driver),
    policyHash: hash(json(plan)),
    file,
    patch,
  };
}
