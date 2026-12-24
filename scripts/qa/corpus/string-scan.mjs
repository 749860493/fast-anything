// Focused VS Code study. Run only on trusted, pinned source in a dedicated lab.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { dir, execute, git, hash, repo, stage } from './checkout.mjs';

const { values } = parseArgs({
  options: { lab: { type: 'string' }, runs: { type: 'string', default: '11' }, help: { type: 'boolean' } },
});
if (values.help) {
  console.log('node scripts/qa/corpus/string-scan.mjs [--lab DIR] [--runs 3..21]');
  process.exit(0);
}
const runs = Number(values.runs);
assert.ok(Number.isInteger(runs) && runs >= 3 && runs <= 21, 'Choose 3 to 21 runs.');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const digest = (file) => hash(readFileSync(file));
const task = json(join(dir, 'revisions.json')).find((row) => row.id === 'vscode');
const expected = JSON.parse(task.expected);
const lab = resolve(values.lab ?? join(repo, 'target', 'qa', 'repositories'));
mkdirSync(lab, { recursive: true });
const { root } = stage(realpathSync(lab), task);
const area = mkdtempSync(join(realpathSync(lab), 'string-scan-'));
const project = join(area, 'project');
const home = join(area, 'store');
console.log('Study directory', area);

// Copy only tracked common modules. Keep the path inventory independent of untracked files.
const tracked = git(root, ['ls-files', '-z', '--', 'src/vs/']).split('\0').filter(Boolean);
const paths = tracked
  .filter((f) => f.endsWith('.ts'))
  .map((f) => f.slice('src/vs/'.length))
  .sort();
assert.equal(paths.length, expected.files);
const common = 'src/vs/base/common/';
const file = common + 'filters.ts';
const files = tracked.filter((f) => f.startsWith(common));
assert.ok(files.includes(file) && files.length <= 256);
let bytes = 0;
for (const name of ['LICENSE.txt', ...files]) {
  const original = join(root, name);
  const stat = lstatSync(original);
  bytes += stat.size;
  assert.ok(stat.isFile() && bytes <= 4 * 1024 * 1024, 'Unexpected common source size or type.');
  const copy = join(project, name);
  mkdirSync(dirname(copy), { recursive: true });
  copyFileSync(original, copy);
}
const sourceSha256 = digest(join(project, file));
mkdirSync(join(project, 'node_modules'));
symlinkSync(join(repo, 'node_modules', 'tsx'), join(project, 'node_modules', 'tsx'), 'junction');
const write = (name, body) => writeFileSync(join(project, name), body + '\n', { flag: 'wx' });
write('package.json', JSON.stringify({ name: 'vscode-string-scan', type: 'module', private: true }));
const queries = [
  'ext',
  'ctrl',
  'editor',
  'file',
  'term',
  'edit',
  'wkb',
  'view',
  'mon',
  'base',
  'btn',
  'conf',
  'svc',
  'test',
  'cmd',
  'code',
];
const passes = 30;
write('data.json', JSON.stringify({ paths, queries, passes }));
const prelude = `import {readFileSync} from 'node:fs';
import {isPatternInWord, fuzzyScore} from './src/vs/base/common/filters.ts';
const {paths,queries,passes}=JSON.parse(readFileSync('data.json','utf8'));
const words=paths.map(path=>path.toLowerCase());`;
write(
  'benchmark.mjs',
  prelude +
    `
let count=0, hash=0;
for (let pass=0; pass<passes; pass++) {
  for (const q of queries) {
    for (const word of words) {
      const match = isPatternInWord(q,0,q.length,word,0,Math.min(word.length,128),true);
      if (match) count++;
      hash=(Math.imul(hash,31)+Number(match))>>>0;
    }
  }
}
console.log(words.length,count,hash);`,
);

// Check the exported function against a simple reference and exercise its matched-position
// writes through the complete public scorer. Neither check is inside the timed workload.
write(
  'check.mjs',
  prelude +
    `
import assert from 'node:assert/strict';
const probes=['','s','vs','base','map','defaults','fuzzy','nope','demo.ts','x','🤝','a\\u0000bc','\\ud800','\\udc00'];
for (const word of words.concat(probes)) for(const q of probes) {
  let i=0;
  for(let j=0;j<word.length;j++) if(i<q.length && word[j]===q[i]) i++;
  assert.equal(isPatternInWord(q,0,q.length,word,0,word.length,true), i===q.length);
}
let matched=0, checksum=0;
for(let pass=0;pass<2;pass++) for(const q of queries) for(let j=0;j<paths.length;j++){
  const result=fuzzyScore(q,q,0,paths[j],words[j],0);
  if(result){
    matched++;
    for(const n of result) checksum=(Math.imul(checksum,31)+n)>>>0;
  }
}
assert.deepEqual({files:paths.length,matched,checksum},${task.expected});`,
);
write(
  'fast.toml',
  `[[workload]]
name = "benchmark"
run = ["node", "--import", "tsx", "benchmark.mjs"]
timeout = "90s"
[checks]
test = ["node", "--import", "tsx", "check.mjs"]
[proof]
runs = ${runs}
fuzz = 8
planted_bugs = 3
[capture]
limit = 24`,
);

function node(args, trial = false) {
  const r = execute(process.execPath, args, project, { FAST_ANYTHING_HOME: home }, trial ? 600000 : 180000);
  if (!r.ok && !(trial && r.code === 3)) throw Error((r.error || r.out).slice(-600));
  return r.out.trim();
}
const stdout = node(['--import', 'tsx', 'benchmark.mjs']);
assert.equal(stdout, '4367 810600 3338724256');
const cli = join(repo, 'dist', 'cli.js');
const scan = JSON.parse(node([cli, 'scan', '--quick', '--json']));
assert.match(scan.session, /^[a-z0-9-]+$/);
assert.equal(scan.scan.stdoutChecks.profile, true);
const name = 'isPatternInWord';
const target = scan.scan.hot.find((row) => row.symbol.file === file && row.symbol.name === name);
assert.ok(
  target?.self > 0 && target.rewrites?.some((rule) => rule.id === 'string-scan'),
  'No measured string scan.',
);
const view = JSON.parse(
  node(
    [
      cli,
      'go',
      '--native',
      '--session',
      scan.session,
      '--focus',
      file + '::' + name,
      '--limit',
      '1',
      '--runs',
      String(runs),
      '--json',
    ],
    true,
  ),
);
const state = join(home, 'v4', hash(realpathSync(project)).slice(0, 16), scan.session);
const [trial] = json(join(state, 'session.json')).attempts;
assert.ok(trial?.result, 'Expected an automatic trial with verifier evidence.');
assert.equal(trial.implementation, 'builtin');
if (trial.result.status === 'keep') {
  assert.equal(view.winner, trial.id);
  assert.ok(trial.result.checks.includes('test'));
  assert.equal(trial.result.observed.stdout, 'exact');
  assert.ok(trial.result.replay?.recorded > 0);
}
assert.equal(trial.choice.rewrite.id, 'string-scan');
assert.deepEqual(trial.paths, [file]);
assert.equal(digest(join(state, trial.id, 'change.patch')), trial.patch);
assert.equal(digest(join(project, file)), sourceSha256);
assert.equal(digest(join(root, file)), sourceSha256);
assert.equal(trial.files[file][0], sourceSha256);
const proof = join(state, trial.id, 'proof-' + trial.patch.slice(0, 16));
assert.equal(digest(join(proof, file)), trial.files[file][1]);
git(root, ['diff', '--quiet', '--no-ext-diff', 'HEAD', '--']);
const result = {
  schema: 1,
  date: new Date().toISOString(),
  project: task.repo,
  ref: task.ref,
  commit: task.hash,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  cpu: cpus()[0]?.model.trim(),
  cli: node([cli, '--version']),
  loader: json(join(repo, 'node_modules', 'tsx', 'package.json')).version,
  focus: target.symbol,
  sourceSha256,
  candidateSha256: trial.files[file][1],
  patchSha256: trial.patch,
  driverSha256: digest(join(project, 'benchmark.mjs')),
  dataSha256: digest(join(project, 'data.json')),
  checkSha256: digest(join(project, 'check.mjs')),
  paths: paths.length,
  queries: queries.length,
  passes,
  calls: paths.length * queries.length * passes,
  stdout,
  expectedFuzzyScore: expected,
  session: scan.session,
  attempt: trial.id,
  runs,
  rule: trial.choice.rewrite.id,
  result: trial.result,
};
writeFileSync(join(area, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
console.log(view.summary);
console.log(join(area, 'result.json'));
if (trial.result.status !== 'keep') process.exitCode = 3;
