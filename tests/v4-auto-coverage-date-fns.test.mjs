// Opt in only with a trusted, existing checkout. Never fetch, install or edit upstream files.
import { parse } from '@babel/parser';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { dir, execute, git, hash, repo } from '../scripts/qa/corpus/checkout.mjs';

const root = process.env.FAST_DATE_FNS_SOURCE;
if (root) {
  test('the CLI profiles and verifies the pinned date-fns formatter', (t) => runFormatter(t, false));
  test('localized dates catch the token index mutation separately', (t) => runFormatter(t, true));
}

// Keep these cases out of the timing driver. Its usual pattern never expands P or p.
function withLocalizedPatterns(driver) {
  const formats = [
    'P',
    'p',
    'PP',
    'pp',
    'PPP',
    'ppp',
    'PPPP',
    'pppp',
    'Pp',
    'PPpp',
    'PPPppp',
    'PPPPpppp',
    'yyyy-MM-dd',
    'HH:mm:ss',
    "'P'",
    "'p'",
    'EEEE, MMMM do yyyy HH:mm:ss XXX',
    "''",
    "yyyy-MM-dd 'at' p",
    "PPP 'at' p",
    'P 🗓️',
    '💡 HH:mm',
    "P 'to' p",
    'P\u00a0p',
  ];
  const command = driver
    .replace('const start =', 'const formats = ' + JSON.stringify(formats) + ';\nconst start =')
    .replace("'EEEE, MMMM do yyyy HH:mm:ss XXX'", 'formats[i % formats.length]');
  assert.ok(command.includes('formats[i % formats.length]'));
  return command;
}

function runFormatter(t, localized) {
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const task = json(join(dir, 'revisions.json')).find((row) => row.id === 'date-fns');
  assert.equal(git(root, ['rev-parse', 'HEAD']), task.hash);
  git(root, ['diff', '--quiet', '--no-ext-diff', 'HEAD', '--', 'src']);
  const parent = join(repo, 'target', 'astra-autofix');
  mkdirSync(parent, { recursive: true });
  const area = mkdtempSync(join(realpathSync(parent), 'tokens-'));
  t.after(() => rmSync(area, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(area, 'project');
  const home = join(area, 'home');
  const write = (file, text) => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), text, { flag: 'wx' });
  };

  // Include just the local runtime imports. Keep the formatter source byte-for-byte intact.
  const files = new Set();
  const add = (file) => {
    if (files.has(file)) return;
    assert.ok(file.startsWith('src' + sep) && !file.includes('..'));
    files.add(file);
    const text = readFileSync(join(root, file), 'utf8');
    write(file, text);
    const ast = parse(text, { sourceType: 'module', plugins: ['typescript'] });
    for (const statement of ast.program.body) {
      if (
        !['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration'].includes(statement.type) ||
        statement.importKind === 'type' ||
        statement.exportKind === 'type'
      )
        continue;
      const path = statement.source?.value;
      if (path?.startsWith('.')) add(join(dirname(file), path.replace(/\.js$/, '.ts')));
    }
  };
  const focus = 'src/format/index.ts';
  add(join('src', 'format', 'index.ts'));
  add(join('src', 'addDays', 'index.ts'));
  assert.equal(files.size, 38);
  write('package.json', '{"name":"formatter-study","private":true,"type":"module"}');
  mkdirSync(join(project, 'node_modules'));
  symlinkSync(join(repo, 'node_modules', 'tsx'), join(project, 'node_modules', 'tsx'), 'junction');
  const driver =
    readFileSync(join(dir, 'drivers', 'date-fns.mjs'), 'utf8')
      .replace(/\r\n/g, '\n')
      .trimEnd() + '\n';
  const passes = localized || process.env.FAST_DATE_FNS_PASSES === '1' ? 1 : 8;
  const command = localized
    ? withLocalizedPatterns(driver)
    : passes === 1
      ? driver
      : driver.replace('const start =', 'for (let pass = 0; pass < 8; pass++) {\nconst start =') + '}\n';
  write('fa-workload.mjs', command);
  write(
    'fast.toml',
    `[[workload]]
name = "benchmark"
run = ["node","--import","tsx","fa-workload.mjs"]
timeout = "90s"
[proof]
runs = 7
fuzz = 8
planted_bugs = 3
[capture]
limit = 24
`,
  );
  const run = (args, trial = false) => {
    const r = execute(
      process.execPath,
      args,
      project,
      {
        FAST_ANYTHING_HOME: home,
        TMP: area,
        TEMP: area,
        TMPDIR: area,
      },
      600000,
    );
    assert.ok(r.ok || (trial && r.code === 3), (r.error || r.out).slice(-600));
    return r.out.trim();
  };
  const stdout = run(['--import', 'tsx', 'fa-workload.mjs']);
  assert.equal(
    stdout.replace(/\r\n/g, '\n'),
    Array(passes)
      .fill(localized ? '466237274' : task.expected)
      .join('\n'),
  );
  const cli = join(repo, 'dist', 'cli.js');
  const scan = JSON.parse(run([cli, 'scan', '--quick', '--json']));
  assert.equal(scan.scan.stdoutChecks.profile, true);
  const hot = scan.scan.hot.find((row) => row.symbol.file === focus && row.symbol.name === 'format');
  assert.ok(hot?.self > 0 && hot.rewrites?.some((rule) => rule.id === 'token-pass'));
  const runs = localized ? 3 : passes === 1 ? 7 : 11;
  const view = JSON.parse(
    run(
      [
        cli,
        'go',
        '--native',
        '--session',
        scan.session,
        '--focus',
        focus + '::format',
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
  const [attempt] = json(join(state, 'session.json')).attempts;
  assert.equal(attempt.choice.rewrite.id, 'token-pass');
  assert.deepEqual(attempt.paths, [focus]);
  assert.equal(readFileSync(join(project, focus), 'utf8'), readFileSync(join(root, focus), 'utf8'));
  const { timing, status, reason, replay, observed } = attempt.result;
  assert.ok(timing, reason);
  assert.equal(observed.stdout, 'exact');
  assert.ok(replay.recorded > 0 && replay.generated > 0 && replay.skipped === 0);
  if (status === 'keep') assert.equal(view.winner, attempt.id);
  else assert.equal(view.winner, undefined);
  if (localized) {
    assert.equal(replay.caught, 3);
    const index = replay.targets[0].counts.mutations.find((row) => row.line === 376);
    assert.equal(index?.kind, 'off by one');
    assert.equal(index.status, 'caught');
  }
  t.diagnostic(
    JSON.stringify({
      status,
      reason,
      passes,
      runs,
      driver: hash(command),
      patch: attempt.patch,
      before: timing.before,
      after: timing.after,
      speedup: timing.speedup,
      low: timing.low,
      high: timing.high,
      replay,
    }),
  );
}
