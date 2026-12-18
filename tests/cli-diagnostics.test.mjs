import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Engine } from '../dist/engine.js';
import { plan } from '../dist/planner.js';
import { problem } from '../dist/problems.js';
import { toolVersionArgs } from '../dist/system.js';
import { diagnoseExcludedProgram } from '../dist/workspace.js';

const temp = mkdtempSync(join(tmpdir(), 'fa-cli-diag-'));
process.env.FAST_ANYTHING_HOME = join(temp, 'home');
test.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }));

function initGitRepo(root) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root });
}

test('verify, apply, and undo immediately refresh PROOF.md, report.html, and report.json', async () => {
  const root = join(temp, 'proof-sync');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'bench.mjs'),
    `export function pairSum(nums) {
  let acc = 0;
  for (let i = 0; i < nums.length; i++) {
    for (let j = 0; j < nums.length; j++) {
      acc += nums[i] + nums[j];
    }
  }
  return acc;
}
let total = 0;
for (let r = 0; r < 24; r++) {
  const arr = Array.from({ length: 4000 + (r % 5) }, (_, i) => (i + r) % 7);
  total += pairSum(arr);
}
console.log('total=' + total);
`,
  );
  initGitRepo(root);

  const e = new Engine(root);
  const scanned = await e.execute('scan', { argv: ['node', 'bench.mjs'] });

  // go --native prepares an attempt (no built-in recipe for the loop) and writes initial PROOF.md.
  const started = await e.execute('go', {
    session: scanned.session,
    mode: 'native',
    runs: 3,
  });
  const stateDir = e.vault.dir(scanned.session);
  const proofPath = join(stateDir, 'PROOF.md');
  const htmlPath = join(stateDir, 'report.html');
  const jsonPath = join(stateDir, 'report.json');
  assert.ok(existsSync(proofPath));
  const beforeProof = readFileSync(proofPath, 'utf8');
  assert.match(beforeProof, /No verified winner|Pending|prepared/);

  const attempt = started.attempt ?? started.attempts[0];
  const editFile = join(stateDir, attempt.id, 'edit', 'bench.mjs');
  const orig = readFileSync(editFile, 'utf8');
  writeFileSync(
    editFile,
    orig.replace(
      `  let acc = 0;
  for (let i = 0; i < nums.length; i++) {
    for (let j = 0; j < nums.length; j++) {
      acc += nums[i] + nums[j];
    }
  }
  return acc;`,
      `  if (Array.isArray(nums) && nums.every((x) => typeof x === 'number' && Number.isInteger(x) && Math.abs(x) < 1000)) {
    let sum = 0;
    for (let i = 0; i < nums.length; i++) sum += nums[i];
    return 2 * nums.length * sum;
  }
  let acc = 0;
  for (let i = 0; i < nums.length; i++) {
    for (let j = 0; j < nums.length; j++) {
      acc += nums[i] + nums[j];
    }
  }
  return acc;`,
    ),
  );

  // Run verify directly WITHOUT calling report: proof artifacts must synchronize immediately.
  const verified = await e.execute('verify', {
    session: scanned.session,
    attempt: attempt.id,
    runs: 3,
  });
  assert.equal(verified.attempt.result.status, 'keep', verified.attempt.result.reason);
  const afterVerifyProof = readFileSync(proofPath, 'utf8');
  assert.notEqual(afterVerifyProof, beforeProof, 'PROOF.md must refresh immediately after verify');
  assert.ok(!afterVerifyProof.includes('| prepared |'));
  assert.ok(!afterVerifyProof.includes('| Pending |'));
  assert.ok(existsSync(htmlPath));
  assert.match(readFileSync(htmlPath, 'utf8'), /Ready for review/);
  const afterVerifyJson = JSON.parse(readFileSync(jsonPath, 'utf8'));
  assert.equal(afterVerifyJson.winner, attempt.id);
  assert.equal(afterVerifyJson.attempts[0].result.status, 'keep');

  // Apply and undo must also refresh report.html immediately without calling report.
  await e.execute('apply', { session: scanned.session, attempt: attempt.id });
  assert.match(readFileSync(htmlPath, 'utf8'), new RegExp('Applied ' + attempt.id));

  await e.execute('undo', { session: scanned.session });
  assert.match(readFileSync(htmlPath, 'utf8'), /Original files restored/);
});

test('plan --port verifies runnable tools and rejects non-working PATH stubs like macOS /usr/bin/javac', () => {
  if (process.platform === 'win32') return;
  const binDir = join(temp, 'fake-path');
  const root = join(temp, 'port-plan-proj');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'app.py'), 'def work(x):\n    return sum(range(x))\n');

  // Failing stub mimicking macOS /usr/bin/javac without an installed JDK.
  const fakeJavac = join(binDir, 'javac');
  writeFileSync(fakeJavac, '#!/bin/sh\necho "Unable to locate a Java Runtime." >&2\nexit 1\n');
  chmodSync(fakeJavac, 0o755);

  // Working compiler stubs: clang++ accepts `--version`; zig ONLY accepts `version`.
  const fakeClang = join(binDir, 'clang++');
  writeFileSync(fakeClang, '#!/bin/sh\necho "clang version 21.0.0"\nexit 0\n');
  chmodSync(fakeClang, 0o755);

  const fakeZig = join(binDir, 'zig');
  writeFileSync(
    fakeZig,
    '#!/bin/sh\nif [ "$1" = "version" ]; then echo "0.14.0"; exit 0; fi\necho "unknown option" >&2\nexit 1\n',
  );
  chmodSync(fakeZig, 0o755);

  assert.deepEqual(toolVersionArgs('zig'), ['version']);
  assert.deepEqual(toolVersionArgs('go'), ['version']);
  assert.deepEqual(toolVersionArgs('lua'), ['-v']);
  assert.deepEqual(toolVersionArgs('kotlinc'), ['-version']);
  assert.deepEqual(toolVersionArgs('javac'), ['--version']);

  const prevPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const scan = {
      level: 'replay',
      files: 1,
      symbols: 1,
      languages: ['python'],
      seconds: 1,
      command: 'python app.py',
      workload: 'adhoc',
      probes: 1,
      notes: [],
      issues: [],
      hot: [
        {
          symbol: { file: 'app.py', name: 'work', line: 1 },
          self: 0.9,
          total: 0.9,
          share: 0.9,
          calls: 10,
          distinct: 10,
          pure: true,
          known: true,
        },
      ],
      flame: [],
      ports: true,
      tests: false,
      runs: 5,
      gain: 0.03,
    };
    const p = plan(scan, root, { mode: 'port' });
    const java = p.choices.find((c) => c.language === 'java');
    const cpp = p.choices.find((c) => c.language === 'cpp');
    const zig = p.choices.find((c) => c.language === 'zig');
    assert.ok(java && cpp && zig);
    assert.equal(java.available, false, 'failing javac stub must be marked unavailable');
    assert.match(java.reason, /Missing javac/);
    assert.equal(cpp.available, true, 'working clang++ must be marked available');
    assert.equal(zig.available, true, 'working zig accepting `zig version` must be marked available');
  } finally {
    process.env.PATH = prevPath;
  }
});

test('missing relative path excluded by .gitignore produces an actionable diagnostic', async () => {
  const root = join(temp, 'cargo-gitignore');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '/target\n');
  writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n');
  writeFileSync(join(root, 'src', 'main.rs'), 'fn main() {}\n');
  initGitRepo(root);

  const fakeBinDir = join(root, 'target', 'release');
  mkdirSync(fakeBinDir, { recursive: true });
  const fakeBin = join(fakeBinDir, 'bench-work');
  writeFileSync(fakeBin, '#!/bin/sh\necho ok\n');
  if (process.platform !== 'win32') chmodSync(fakeBin, 0o755);

  const e = new Engine(root);
  await assert.rejects(e.execute('scan', { argv: ['./target/release/bench-work'] }), (err) => {
    assert.match(err.message, /excluded by \.gitignore/i);
    assert.match(err.message, /target\//);
    assert.match(err.message, /\[checks\]\.build|cargo run/i);
    const p = problem(err);
    assert.equal(p.code, 'excluded_artifact');
    assert.ok(p.hint);
    return true;
  });
});

test('nested .gitignore diagnostic reports exact matched rule, relative path, and post-build context', () => {
  const root = join(temp, 'nested-gitignore');
  const snap = join(temp, 'nested-gitignore-snap');
  mkdirSync(join(root, 'sub', 'out'), { recursive: true });
  mkdirSync(join(snap, 'sub'), { recursive: true });
  writeFileSync(join(root, 'sub', '.gitignore'), 'out/\n');
  writeFileSync(join(root, 'sub', 'out', 'runner'), '#!/bin/sh\necho ok\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });

  const msg = diagnoseExcludedProgram(root, snap, 'cannot find the program ./sub/out/runner', false);
  assert.ok(msg, 'expected diagnostic message');
  assert.match(msg, /sub\/\.gitignore:1:out\//);
  assert.match(msg, /sub\/out\/runner/);
  assert.match(msg, /\[checks\]\.build/);

  const postBuild = diagnoseExcludedProgram(root, snap, 'cannot find the program ./sub/out/runner', true);
  assert.ok(postBuild);
  assert.match(postBuild, /after running \[checks\]\.build/);
});
