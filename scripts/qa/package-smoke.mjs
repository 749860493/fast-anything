// Smoke-test the actual tarball in a fresh installation outside the checkout.
// Copy TypeScript examples out of node_modules before running Node's type stripper.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
// The first archive is the CLI. Any others, such as a platform package, are installed beside it.
const [first, ...others] = process.argv.slice(2).filter((a) => a !== '--offline');
const filename = resolve(first ?? 'el4cteo-fast-anything-' + pkg.version + '.tgz');
const extra = others.map((a) => resolve(a));
assert.ok(existsSync(filename), 'Run npm pack first.');
const temp = mkdtempSync(join(tmpdir(), 'fast-anything-installed-'));
const install = join(temp, 'package'),
  caseDir = join(temp, 'shop');
const env = { ...process.env, FAST_ANYTHING_HOME: join(temp, 'sessions') };
const run = (exe, args, cwd = temp) =>
  execFileSync(exe, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 180000 });
const installPackage = () => {
  // Fixed filenames keep shell parsing on Windows independent of user paths.
  cpSync(filename, join(temp, 'release.tgz'));
  extra.forEach((file, i) => cpSync(file, join(temp, 'extra-' + i + '.tgz')));
  const args = [
    'install',
    '--prefix',
    'package',
    '--ignore-scripts',
    '--no-fund',
    '--no-audit',
    './release.tgz',
    ...extra.map((_, i) => './extra-' + i + '.tgz'),
  ];
  if (process.argv.includes('--offline')) args.push('--offline');
  if (process.platform === 'win32') run('cmd.exe', ['/d', '/c', 'npm', ...args]);
  else run('npm', args);
};
async function verify() {
  installPackage();
  const root = join(install, 'node_modules', '@el4cteo', 'fast-anything');
  for (const name of [
    'demo.gif',
    'cli.md',
    'benchmarks/windows-x64.json',
    'assets/wordmark-gap.svg',
    'fast-anything-help.png',
    'benchmark-typescript.html',
    'fast-anything-context.png',
    'fast-anything-cli.png',
    'benchmark-vue.html',
    'benchmark-vue-pairs.html',
    'benchmark-zod-source.html',
    'benchmarks/zod-confirmation-windows-x64.json',
    'benchmarks/repositories-windows-x64.json',
    'benchmarks/vue-style.patch',
  ])
    assert.ok(existsSync(join(root, 'docs', name)), name);
  for (const name of ['fast-anything', 'fast-optimize', 'fast-port', 'fast-verify'])
    assert.ok(existsSync(join(root, 'skills', name, 'SKILL.md')));
  const win = process.platform === 'win32';
  const bin = join(install, 'node_modules', '.bin', 'fast-anything' + (win ? '.cmd' : ''));
  const version = win
    ? run('cmd.exe', ['/d', '/c', 'package\\node_modules\\.bin\\fast-anything.cmd', '--version'])
    : run(bin, ['--version']);
  assert.equal(version.trim(), pkg.version);
  cpSync(join(root, 'examples', 'ts-invoices'), caseDir, { recursive: true });
  const config = JSON.parse(
    run(process.execPath, [join(root, 'dist', 'cli.js'), 'mcp', '--config', 'json', '--cwd', caseDir]),
  ).mcpServers['fast-anything'];
  const client = new Client({ name: 'package-smoke', version: '1' });
  const transport = new StdioClientTransport({ ...config, env });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 240000 });
    assert.ok(!res.isError, JSON.stringify(res.content));
    return res.structuredContent;
  };
  const load = () => ['format.ts', 'filter.ts'].map((f) => readFileSync(join(caseDir, f)));
  const original = load(),
    reference = run(process.execPath, ['report.ts'], caseDir);
  try {
    assert.equal(client.getServerVersion().version, pkg.version);
    const { tools } = await client.listTools();
    const names = [
      'doctor',
      'languages',
      'inspect',
      'scan',
      'plan',
      'context',
      'prepare',
      'verify',
      'go',
      'status',
      'history',
      'diff',
      'report',
      'apply',
      'undo',
    ];
    assert.deepEqual(tools.map((t) => t.name).sort(), names.map((n) => 'fast_' + n).sort());
    assert.equal((await call('fast_inspect')).outcome, 'ready');
    const result = await call('fast_go', { mode: 'native', bundle: true, runs: 5 });
    assert.deepEqual(load(), original);
    const { session, winner } = result;
    assert.equal(result.outcome, 'verified', JSON.stringify(result.attempts.map((a) => a.result?.reason)));
    const status = await call('fast_status', { session });
    assert.equal(status.winner, winner);
    assert.deepEqual(status.scan.stdoutChecks, { profile: true, census: true });
    const explanation = await call('fast_context', { session, attempt: winner, compact: true });
    assert.equal(
      explanation.context.opportunity.focus.file,
      status.attempts.find((a) => a.id === winner).focus.file,
    );
    assert.ok(explanation.context.checks.includes('test'));
    assert.equal(explanation.actions[0].tool, 'fast_plan');
    const next = status.actions[0];
    assert.equal(next.tool, 'fast_diff');
    const [cli, ...args] = next.argv;
    const diff = JSON.parse(run(cli, args));
    assert.equal(diff.diff, (await call(next.tool, next.args)).diff);
    assert.equal(diff.actions[0].effect, 'apply');
    assert.equal(diff.attempt.result.replay.targets.length, 2);
    assert.deepEqual(diff.attempt.result.observed, { stdout: 'exact', files: 0, state: 0 });
    const report = await call('fast_report', { session });
    const html = readFileSync(report.report, 'utf8');
    assert.ok(html.includes('Combined changes'));
    assert.equal(html.match(/<i title=/g)?.length, 15);
    assert.ok(html.includes('Required lower bound'));
    const applied = await call('fast_apply', { session, attempt: winner });
    try {
      assert.equal(applied.outcome, 'applied');
      assert.ok(load().every((value, i) => !value.equals(original[i])));
      assert.equal(run(process.execPath, ['report.ts'], caseDir), reference);
      run(process.execPath, ['test.ts'], caseDir);
    } finally {
      assert.equal((await call('fast_undo', { session })).outcome, 'undone');
    }
    assert.deepEqual(load(), original);
    assert.equal(run(process.execPath, ['report.ts'], caseDir), reference);
    console.log(
      pkg.version,
      '·',
      tools.length,
      'MCP tools · CLI, project checks, report, apply and exact undo passed',
    );
  } finally {
    await client.close();
  }
}
try {
  await verify();
} finally {
  rmSync(temp, { force: true, recursive: true, maxRetries: 5 });
}
