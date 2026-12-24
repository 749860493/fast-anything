import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, cpSync } from 'node:fs';
import { Engine } from '../dist/engine.js';
import { coverage, language, languageInfo } from '../dist/languages.js';
import { indexedCollection } from '../dist/collections.js';
import { advise, question } from '../dist/advisor.js';
import { targets } from '../dist/planner.js';
import { bin } from '../dist/system.js';
const home = mkdtempSync(join(tmpdir(), 'fa matrix-'));
process.env.FAST_ANYTHING_HOME = join(home, 'artifacts');
test.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
test('source support matrix distinguishes installed launchers, profiles, automatic probes and drivers', () => {
  const all = languageInfo(undefined, { node: 'v26', clang: 'test', python: 'test' });
  assert.deepEqual(
    all.map((r) => r.language),
    coverage.sources,
  );
  assert.ok(all.every((r) => r.stdin && r.workload && r.extensions.length && r.note));
  for (const row of all) {
    if (row.replay === 'driver') assert.ok(row.example, row.language);
    if (!row.example) continue;
    const root = resolve(row.example.match(/--cwd (\S+)/)[1]);
    assert.ok(existsSync(root), row.example);
    if (row.replay === 'driver') {
      const inputs = row.example.match(/--inputs (\S+)/);
      assert.ok(existsSync(join(root, inputs ? inputs[1] : 'fast-replay.json')), row.example);
    }
  }
  for (const row of all)
    for (const ext of row.extensions) assert.equal(language('src/sample.' + ext), row.language);
  for (const [query, name, replay] of [
    ['python', 'python', 'integrated'],
    ['.TSX', 'typescript', 'integrated'],
    ['c++', 'cpp', 'automatic'],
    ['C#', 'csharp', 'automatic'],
    ['F#', 'fsharp', 'automatic'],
    ['Objective-C', 'objectivec', 'automatic'],
    ['src/a.rs', 'rust', 'automatic'],
    ['test.sv', 'verilog', 'driver'],
    ['.v', 'v', 'automatic'],
    ['SQL', 'sql', 'driver'],
  ]) {
    const [row] = languageInfo(query, {});
    assert.equal(row.language, name);
    assert.equal(row.replay, replay);
    assert.deepEqual(row.onPath, []);
  }
  assert.equal(languageInfo('Rust', {})[0].profile, 'optional');
  assert.equal(languageInfo('Zig', {})[0].profile, 'custom');
  assert.equal(languageInfo('Go', {})[0].profile, 'optional');
  assert.deepEqual(languageInfo('d', { ldc2: 'yes' })[0].onPath, ['ldc2']);
  assert.throws(() => languageInfo('__proto__', {}), /unknown language/i);
});
test('a configured profiling command attributes a separate timed executable, and --whole bypasses it', async () => {
  const root = join(home, 'configured-profile');
  mkdirSync(root);
  writeFileSync(join(root, 'calc.foo'), 'code');
  const payload = { functions: [{ file: 'calc.foo', name: 'entry', line: 1, self: 0.2, calls: 3 }] };
  const profile = [
    '@json',
    'node',
    '-e',
    'process.stdin.resume(); console.log(' + JSON.stringify(JSON.stringify(payload)) + ')',
  ];
  writeFileSync(
    join(root, 'fast.toml'),
    '[[workload]]\nname="calc"\nrun=["node","-e","console.log(42)"]\nprofile=' +
      JSON.stringify(profile) +
      '\n',
  );
  const e = new Engine(root);
  const scan = await e.execute('scan');
  assert.equal(scan.scan.level, 'profile');
  assert.equal(scan.scan.hot[0].symbol.name, 'entry');
  assert.ok(!scan.scan.command.includes('@json'));
  const whole = await e.execute('scan', { whole: true });
  assert.equal(whole.scan.level, 'workload');
  assert.equal(whole.scan.callReplay, undefined);
});
test(
  'the Windows batch example runs when the current folder is hidden from cmd.exe',
  { skip: process.platform === 'win32' ? false : 'Requires Windows cmd.exe' },
  () => {
    const [row] = languageInfo('batch', {});
    const argv = row.example.split(' -- ')[1].split(' ');
    assert.equal(argv[0], 'cmd.exe');
    // Windows can be configured to leave the current folder out of the search path.
    const run = spawnSync(argv[0], argv.slice(1), {
      cwd: resolve('examples/v4-batch'),
      env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
      input: 'IT-0421\n',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'IT');
    const doc = readFileSync(resolve('docs/calls-command.md'), 'utf8');
    assert.ok(doc.includes('-- ' + argv.join(' ')), 'the guide shows the same command');
  },
);
test('advice can reorder eligible strategies but never add a command or change scope', () => {
  const p = {
    mode: 'auto',
    focus: { file: 'main.ts', name: 'run', line: 1 },
    choices: [
      { strategy: 'algorithm', available: true },
      { strategy: 'port-cpp', available: true },
      { strategy: 'port-zig', available: false },
    ],
  };
  assert.ok(question(p, { hot: [] }).includes('port-cpp'));
  assert.ok(!question(p, { hot: [] }).includes('port-zig'));
  assert.equal(
    advise(p, '{"strategy":"port-cpp","reason":"numeric buffer"}').choices[0].strategy,
    'port-cpp',
  );
  for (const choice of ['port-zig', 'anything'])
    assert.throws(() => advise(p, JSON.stringify({ strategy: choice, reason: 'invalid' })));
  assert.throws(() => advise(p, '{"strategy":"algorithm","reason":"local","command":"foo"}'));
});
test('source recognition, editable languages and bounded local edits', () => {
  assert.ok(coverage.sources.length >= 50);
  const all = targets(home);
  for (const name of [
    'lua',
    'julia',
    'csharp',
    'go',
    'kotlin',
    'python',
    'rust',
    'cpp',
    'typescript',
    'fortran',
    'dart',
    'ocaml',
    'zig',
    'cuda',
    'r',
    'ruby',
  ]) {
    assert.ok(
      all.some((t) => t.language === name),
      name,
    );
  }
  for (const file of [
    'ruby/main.rb',
    'go/main.go',
    'php/main.php',
    'rust/main.rs',
    'cpp/main.cpp',
    'java/Main.java',
    'swift/main.swift',
    'csharp/Main.cs',
  ]) {
    const source = readFileSync(resolve('examples', file), 'utf8');
    assert.equal(language(file), file.split('/')[0]);
    const a = { focus: { name: '[workload]', line: 1, file } };
    const result = indexedCollection(source, a);
    assert.ok(result && result !== source, file);
    assert.ok(!indexedCollection(result, a));
  }
  assert.ok(
    readFileSync(join(bin, '..', 'fa-profiler' + (process.platform === 'win32' ? '.exe' : ''))).length >
      1000,
  );
});
test('indexedCollection edits the focused function when an earlier function has the same loop', () => {
  const source = `def earlier(values)
  seen = []
  values.each do |value|
    seen << value unless seen.include?(value)
  end
  seen
end

def focused(values)
  seen = []
  values.each do |value|
    seen << value unless seen.include?(value)
  end
  seen
end
`;
  const a = { focus: { name: 'focused', line: 9, file: 'main.rb' } };
  const result = indexedCollection(source, a);
  assert.ok(result);
  const split = result.indexOf('def focused');
  assert.match(result.slice(0, split), /def earlier\(values\)\n  seen = \[\]/);
  assert.match(result.slice(split), /return values\.uniq/);
});
test('qualified focus names match the last segment and the nearest repeated loop', () => {
  const swift = `func uniqueCount(_ ids: [Int]) -> Int { var seen = [Int]() for x in ids where !seen.contains(x) { seen.append(x) } return seen.count }\n`;
  const swiftResult = indexedCollection(swift, {
    focus: { name: 'A.uniqueCount', line: 1, file: 'main.swift' },
  });
  assert.ok(swiftResult);
  assert.match(swiftResult, /return Set\(ids\)\.count/);

  const cppFn = `int unique_count(const std::vector<int>& ids) { std::vector<int> seen; for (int id : ids) { bool found = false; for (int prior : seen) if (prior == id) { found = true; break; } if (!found) seen.push_back(id); } return static_cast<int>(seen.size()); }`;
  const cpp = `${cppFn}\n${cppFn}\n`;
  const cppResult = indexedCollection(cpp, {
    focus: { name: 'fast.unique_count', line: 2, file: 'main.cpp' },
  });
  assert.ok(cppResult);
  const cppBody = cppResult.replace(/^#include <unordered_set>\n/, '');
  const cppSplit = cppBody.indexOf('\n');
  assert.match(cppBody.slice(0, cppSplit), /std::vector<int> seen/);
  assert.match(cppBody.slice(cppSplit), /std::unordered_set<int>/);

  const rustFn = `fn unique_count(ids: &[i32]) -> usize { let mut seen = Vec::new(); for x in ids { if !seen.contains(x) { seen.push(*x); } } seen.len() }`;
  const rust = `${rustFn}\n${rustFn}\n`;
  const rustResult = indexedCollection(rust, {
    focus: { name: 'fast::unique_count', line: 2, file: 'main.rs' },
  });
  assert.ok(rustResult);
  const rustSplit = rustResult.indexOf('\n');
  assert.match(rustResult.slice(0, rustSplit), /Vec::new/);
  assert.match(rustResult.slice(rustSplit), /HashSet/);
});
test('an arbitrary runtime needs observable results, and a wrong answer never reaches timing', async () => {
  const root = join(home, 'foreign');
  mkdirSync(root);
  const file = join(root, 'calc.unknown');
  writeFileSync(file, '100');
  writeFileSync(
    join(root, 'fast.toml'),
    '[project]\nlanguages=["other"]\n[[workload]]\nname="calc"\nrun=["node","-e","console.log(require(\'fs\').readFileSync(\'calc.unknown\',\'utf8\'))"]\n',
  );
  const e = new Engine(root);
  const scan = await e.execute('scan', { whole: true });
  assert.equal(scan.scan.level, 'workload');
  const { workspace, attempt } = await e.execute('prepare', { mode: 'native', focus: 'calc.unknown' });
  assert.equal(attempt.choice.language, 'unknown');
  writeFileSync(join(workspace, 'calc.unknown'), '101');
  const wrong = await e.execute('verify', { attempt: attempt.id, runs: 3 });
  assert.equal(wrong.attempt.result.status, 'rejected');
  assert.match(wrong.attempt.result.reason, /output/);
  assert.equal(readFileSync(file, 'utf8'), '100');
  const silent = await e.execute('scan', { whole: true, argv: ['node', '-e', 'void 0'] });
  const draft = await e.execute('prepare', {
    session: silent.session,
    mode: 'native',
    focus: 'calc.unknown',
  });
  writeFileSync(join(draft.workspace, 'calc.unknown'), '102');
  const verdict = await e.execute('verify', {
    session: silent.session,
    attempt: draft.attempt.id,
    runs: 3,
  });
  assert.match(verdict.attempt.result.reason, /insufficient whole-workload evidence/);
});
test('Rust sources build outside the timed command and retain workload-only evidence', async () => {
  const root = join(home, 'compiled');
  cpSync(resolve('examples/rust'), root, { recursive: true });
  const e = new Engine(root);
  const r = await e.execute('go', { mode: 'native', runs: 3, whole: true });
  assert.equal(r.scan.level, 'workload');
  assert.equal(r.attempts[0].choice.language, 'rust');
  const verdict = r.attempts[0].result;
  assert.equal(verdict.level, 'workload', verdict.reason);
  assert.equal(verdict.replay, null);
  assert.ok(verdict.checks.includes('build'));
  assert.equal(verdict.timing.samples.base.length, 3);
  assert.match(readFileSync(r.report, 'utf8'), /No per-call replay/);
});
test('a Cargo project is timed by function and its sources stay as they were', async (t) => {
  if (spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status !== 0)
    return t.skip('cargo is not installed');
  const root = join(home, 'cargo');
  cpSync(resolve('examples/rust-cargo'), root, { recursive: true });
  const before = readFileSync(join(root, 'src/main.rs'), 'utf8');
  const e = new Engine(root);
  const { scan } = await e.execute('scan', { argv: ['cargo', 'run', '--release', '--quiet'] });
  assert.equal(scan.level, 'profile', scan.notes.join('\n'));
  assert.ok(scan.languages.includes('rust'));
  assert.deepEqual(
    [scan.hot[0].symbol.file, scan.hot[0].symbol.name, scan.hot[0].calls],
    ['src/main.rs', 'unique_count', 1],
  );
  assert.ok(scan.hot[0].self > 0 && scan.hot[0].share > 0);
  assert.equal(readFileSync(join(root, 'src/main.rs'), 'utf8'), before);
  assert.ok(!readFileSync(join(root, 'Cargo.toml'), 'utf8').includes('fa_prof_rt'));
});
test('custom collector can profile a new source language and cannot nominate a file outside the snapshot', async () => {
  const root = join(home, 'plugin');
  mkdirSync(root);
  writeFileSync(join(root, 'app.foo'), 'test\n');
  const profile = JSON.stringify({
    functions: [
      { file: 'app.foo', name: 'parse', line: 1, self: 0.1, share: 0.4, calls: 9 },
      { file: '../outside.foo', name: 'ignored', line: 1, self: 1 },
    ],
  });
  const e = new Engine(root);
  const scan = await e.execute('scan', {
    argv: ['node', '-e', 'console.log(42)'],
    profileCommand: [
      '@json',
      'node',
      '-e',
      'process.stdin.resume(); console.log(' + JSON.stringify(profile) + ')',
    ],
  });
  assert.equal(scan.scan.level, 'profile');
  assert.deepEqual(scan.scan.languages, ['foo']);
  assert.deepEqual(
    scan.scan.hot.map((h) => h.symbol.name),
    ['parse'],
  );
  const plan = await e.execute('plan', { mode: 'native' });
  assert.equal(plan.plan.choices[0].language, 'foo');
});
