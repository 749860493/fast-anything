import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../dist/engine.js';
import { recipe } from '../dist/recipes.js';
import { runService } from '../dist/service/index.js';

test(
  'a service preview and a private whole-command scan reject a changed response before timing',
  { timeout: 60000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'fa-service-check-'));
    t.after(() => rmSync(temp, { force: true, recursive: true, maxRetries: 5 }));
    const root = join(temp, 'project');
    mkdirSync(root);
    process.env.FAST_ANYTHING_HOME = join(temp, 'home');
    const source = `import {createServer} from 'node:http';
createServer((req,res)=>res.end(req.url==='/health'?'ok':'PRIVATE-v1')).listen(Number(process.env.PORT), process.env.HOST);
`;
    writeFileSync(join(root, 'catalog.mjs'), source);
    const scenario = 'visitors.json';
    writeFileSync(
      join(root, scenario),
      JSON.stringify({
        start: ['node', 'catalog.mjs'],
        iterations: 3,
        warmup: 1,
        requests: [{ name: 'catalog', path: '/catalog?user=PRIVATE' }],
      }),
    );

    const preview = execFileSync(
      process.execPath,
      [resolve('dist/cli.js'), 'service', '--scenario', scenario, '--cwd', root, '--json'],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      },
    );
    assert.doesNotMatch(preview, /PRIVATE/);
    const v = JSON.parse(preview);
    assert.equal(v.outcome, 'measured');
    assert.equal(v.service.requests, 3);

    const engine = new Engine(root);
    await assert.rejects(engine.execute('scan', { scenario, argv: ['node', 'other.mjs'] }), /scenario/);
    const scan = await engine.execute('scan', { scenario });
    assert.equal(scan.scan.level, 'workload');
    const edit = await engine.execute('prepare', {
      session: scan.session,
      mode: 'native',
      focus: 'catalog.mjs',
    });
    writeFileSync(join(edit.workspace, 'catalog.mjs'), source.replace('PRIVATE-v1', 'PRIVATE-v2'));
    const verified = await engine.execute('verify', {
      session: scan.session,
      attempt: edit.attempt.id,
      runs: 3,
    });
    assert.match(verified.attempt.result.reason, /candidate output/);
    assert.equal(verified.attempt.result.status, 'rejected');
    assert.equal(verified.attempt.result.timing, undefined);
    assert.equal(verified.winner, undefined);
    assert.doesNotMatch(JSON.stringify([scan, verified]), /PRIVATE/);
    assert.equal(readFileSync(join(root, 'catalog.mjs'), 'utf8'), source);
  },
);

test(
  'a scenario scan scopes the built-in SQLite candidate to a private application file',
  { timeout: 60000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'fa-service-plan-'));
    t.after(() => rmSync(temp, { force: true, recursive: true, maxRetries: 5 }));
    process.env.FAST_ANYTHING_HOME = join(temp, 'home');
    const root = join(temp, 'project');
    cpSync(resolve('examples/v4-service'), root, { recursive: true });
    const scenario = 'fast-service.json';
    const file = join(root, scenario);
    const config = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...config, warmup: 0, iterations: 1 }));
    const original = readFileSync(join(root, 'orders.mjs'), 'utf8');
    const engine = new Engine(root);
    const scan = await engine.execute('scan', { scenario });
    assert.equal(scan.scan.level, 'workload');
    const [lead] = scan.scan.hot;
    assert.equal(lead.symbol.file, 'orders.mjs');
    assert.equal(lead.symbol.name, '[workload]');
    assert.equal(lead.rewrites[0].id, 'sqlite-index');
    assert.ok(!scan.scan.hot.some((h) => h.symbol.file === scenario));
    assert.doesNotMatch(JSON.stringify(scan), /SELECT COUNT|INSERT INTO|account-summary/);
    await assert.rejects(
      engine.execute('prepare', { session: scan.session, focus: scenario, mode: 'native' }),
    );
    const trial = await engine.execute('prepare', {
      session: scan.session,
      focus: 'orders.mjs',
      mode: 'native',
    });
    assert.equal(trial.attempt.choice.strategy, 'sqlite-index');
    assert.equal(await recipe(trial.workspace, trial.attempt), true);
    assert.match(readFileSync(join(trial.workspace, 'orders.mjs'), 'utf8'), /CREATE INDEX/);
    const result = await runService(trial.workspace);
    assert.equal(result.requests, 4);
    assert.equal(readFileSync(join(root, 'orders.mjs'), 'utf8'), original);
  },
);
