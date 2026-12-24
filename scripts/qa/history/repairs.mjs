// Compare an automatic optimization with an independently authored edit.
// Never apply either patch to the input project. All staging lives in target/.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { root, lab, env, hash, json, write, materialize, project, sources } from './fixtures.mjs';
import { candidate } from './vscode-edit.mjs';
import { identifyBuild } from './identity.mjs';

const { values } = parseArgs({
  options: {
    cli: { type: 'string' },
    only: { type: 'string' },
    prepare: { type: 'boolean' },
    reverse: { type: 'boolean' },
  },
});
const cli = resolve(values.cli ?? join(root, 'dist', 'cli.js'));
mkdirSync(lab, { recursive: true });
const area = mkdtempSync(join(lab, 'repairs-'));
const build = identifyBuild(cli);
const home = join(area, 'state');
const runtime = { ...env, FAST_ANYTHING_HOME: home, TSX_DISABLE_CACHE: '1' };
const read = (path) => readFileSync(path, 'utf8');
const opts = (cwd) => ({
  cwd,
  env: runtime,
  encoding: 'utf8',
  timeout: 435000,
  windowsHide: true,
  maxBuffer: 16000000,
});
const run = (dir, args) => execFileSync(process.execPath, args, opts(dir)).trim();
const gitCheck = (dir, diff) =>
  execFileSync('git', ['apply', '--no-index', '--check', '-'], { ...opts(dir), input: diff });
function invoke(dir, step, ...args) {
  const res = spawnSync(process.execPath, [cli, ...args, '--json'], opts(dir));
  if (res.stderr) write(area, step + '.log', res.stderr);
  write(area, step + '.json', res.stdout);
  assert.ifError(res.error);
  assert.ok([0, 3].includes(res.status), step + ' failed. ' + (res.stderr || res.stdout).slice(-600));
  return JSON.parse(res.stdout);
}
function command(dir, run, test) {
  const body = [
    '[[workload]]',
    'name = "check"',
    'run = ' + JSON.stringify(run),
    '',
    '[checks]',
    'test = ' + JSON.stringify(test),
    '',
    '[proof]',
    'fuzz = 16',
    'planted_bugs = 3',
    'runs = 9',
    '',
  ].join('\n');
  write(dir, 'fast.toml', body);
}
async function stage(id) {
  const vs = id === 'vscode';
  const study = sources.find((x) => x.id === (vs ? 'vscode' : 'zod-lazy'));
  const part = vs ? 'before' : 'after';
  await materialize(study);
  const dir = join(area, id);
  const file = vs ? 'subject.ts' : 'packages/zod/src/v4/core/util.ts';
  const subject = join(dir, file);
  let argv, tests;
  if (vs) {
    project(study, part, dir);
    argv = ['node', 'driver.mjs', 'progress'];
    tests = ['node', '--test', 'check.mjs'];
  } else {
    const source = join(area, 'zod-input');
    project(study, part, source);
    cpSync(source + '-source', join(dir, 'packages/zod/src/v4'), { recursive: true });
    write(dir, 'package.json', json({ name: 'enum-workload', type: 'module', private: true }));
    const loader = join(dir, 'node_modules/tsx');
    mkdirSync(dirname(loader));
    symlinkSync(join(root, 'node_modules/tsx'), loader, 'junction');
    assert.equal(realpathSync(loader), realpathSync(join(root, 'node_modules/tsx')));
    write(
      dir,
      'driver.mjs',
      read(join(root, 'scripts/qa/corpus/drivers/zod.mjs')).replaceAll('\r\n', '\n'),
    );
    write(
      dir,
      'check.mjs',
      [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import * as z from './packages/zod/src/v4/index.ts';",
        "test('numeric and string enum inputs',()=>{",
        " const n=z.enum({Cash:0,Card:1,0:'Cash',1:'Card'});",
        ' for(const v of [0,1])assert.equal(n.parse(v),v);',
        " for(const v of [2,'Cash',undefined,'1'])assert.equal(n.safeParse(v).success,false);",
        " assert.equal(z.enum({Start:'start',End:'end'}).parse('end'),'end');",
        '});',
      ].join('\n') + '\n',
    );
    argv = ['node', '--import', 'tsx', 'driver.mjs'];
    tests = ['node', '--import', 'tsx', '--test', 'check.mjs'];
  }
  command(dir, argv, tests);
  run(dir, tests.slice(1));
  const output = JSON.parse(run(dir, argv.slice(1)));
  const before = hash(readFileSync(subject));
  const identify = {
    id,
    started: new Date().toISOString(),
    order: values.reverse ? 'reverse' : 'forward',
    build,
    independentSha256: hash(
      readFileSync(join(import.meta.dirname, vs ? 'compare-vscode.mjs' : '../feats/zod/compare.mjs')),
    ),
    source: study[part].sha,
    author: vs ? 'agent' : 'builtin',
    before,
    output,
    driverSha256: hash(readFileSync(join(dir, 'driver.mjs'))),
    testsSha256: hash(readFileSync(join(dir, 'check.mjs'))),
    policySha256: hash(readFileSync(join(dir, 'fast.toml'))),
  };
  if (values.prepare) {
    const scan = invoke(dir, id + '-scan', 'scan');
    assert.ok(scan.session);
    const hot = scan.scan.hot.map((h) => [
      h.symbol.file,
      h.symbol.name,
      h.calls,
      h.rewrites?.map((r) => r.id),
    ]);
    console.log(id, scan.scan.level, hot.slice(0, 5));
    return;
  }
  let outcome;
  if (vs) {
    const scan = invoke(dir, id + '-scan', 'scan');
    const prep = invoke(
      dir,
      id + '-prep',
      'prepare',
      '--session',
      scan.session,
      '--native',
      '--focus',
      'subject.ts::fixCarriageReturn',
      '--strategy',
      'algorithm',
    );
    const edited = join(prep.workspace, file);
    assert.equal(hash(readFileSync(edited)), before);
    writeFileSync(edited, candidate(read(edited)));
    outcome = invoke(
      dir,
      id + '-verify',
      'verify',
      '--session',
      scan.session,
      '--attempt',
      prep.attempt.id,
      '--runs',
      '9',
    );
  } else {
    outcome = invoke(
      dir,
      id + '-optimize',
      'optimize',
      '--native',
      '--runs',
      '9',
      '--limit',
      '2',
      '--budget',
      '6m',
    );
  }
  const state = join(home, 'v4', hash(realpathSync.native(dir)).slice(0, 16), outcome.session);
  const session = JSON.parse(read(join(state, 'session.json')));
  const a = session.attempts.find((a) => a.id === outcome.winner) ?? session.attempts.at(-1);
  assert.ok(a?.result, 'No measured candidate. Inspect the saved CLI response.');
  const result = a.result;
  console.log(id, a.implementation, a.focus.name, result.status, result.reason);
  assert.equal(hash(readFileSync(subject)), before);
  if (!vs) {
    assert.equal(session.request.focus, undefined);
    assert.equal(a.implementation, 'builtin');
    assert.equal(a.choice.rewrite?.id, 'membership');
    assert.equal(a.focus.name, 'getEnumValues');
  }
  if (vs) assert.equal(a.focus.name, 'fixCarriageReturn');
  if (!outcome.winner) {
    assert.ok(['inconclusive', 'rejected'].includes(result.status));
    write(
      area,
      id + '-summary.json',
      json({
        ...identify,
        focus: a.focus.name,
        status: result.status,
        reason: result.reason,
        replay: result.replay,
        timing: result.timing,
      }),
    );
    process.exitCode = 3;
    return;
  }
  assert.equal(outcome.winner, a.id);
  assert.equal(result.status, 'keep');
  assert.equal(result.level, 'replay');
  assert.equal(result.replay.capture.tests, 'passed');
  assert.ok(result.replay.heldOut > 0);
  assert.equal(result.timing.recheck.agrees, true);
  assert.equal(result.observed.stdout, 'exact');
  assert.deepEqual(a.paths, [file]);
  const diff = read(join(state, a.id, 'change.patch'));
  assert.equal(hash(diff), a.patch);
  gitCheck(dir, diff);
  const proof = join(state, a.id, 'proof-' + a.patch.slice(0, 16));
  const after = hash(readFileSync(join(proof, file)));
  assert.deepEqual(a.files[file], [before, after]);
  assert.notEqual(after, before);
  assert.deepEqual(JSON.parse(run(proof, argv.slice(1))), output);
  const compare = vs
    ? ['scripts/qa/history/compare-vscode.mjs']
    : ['--import', 'tsx', 'scripts/qa/feats/zod/compare.mjs'];
  const validation = JSON.parse(run(root, [...compare, dir, proof]));
  let exportHash = a.patch;
  if (vs) {
    const [[name, source]] = Object.entries(study.before.files);
    const whole = join(area, 'original-file');
    write(whole, source.path, readFileSync(join(lab, 'source', name)));
    const fullDiff = diff
      .replaceAll('a/subject.ts', 'a/' + source.path)
      .replaceAll('b/subject.ts', 'b/' + source.path)
      .replace(/^index [a-f0-9]+\.\.[a-f0-9]+ [0-7]+\n/m, '');
    gitCheck(whole, fullDiff);
    write(area, 'vscode-upstream.patch', fullDiff);
    exportHash = hash(fullDiff);
  }
  write(
    area,
    id + '-summary.json',
    json({
      ...identify,
      after,
      status: result.status,
      focus: a.focus.name,
      patch: a.patch,
      exportHash,
      outputChecked: true,
      checks: result.checks,
      observed: result.observed,
      replay: result.replay,
      timing: result.timing,
      validation,
    }),
  );
  console.log(id, 'validated', validation, 'speedup', result.timing.speedup);
}
console.log('Repairs', area);
assert.ok(!values.only || ['zod', 'vscode'].includes(values.only));
const queue = values.only ? [values.only] : ['zod', 'vscode'];
for (const id of values.reverse ? queue.reverse() : queue) await stage(id);
