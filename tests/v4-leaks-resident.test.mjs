import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { analyze } from '../dist/leaks/analysis.js';
import { renderLeaks } from '../dist/leaks/index.js';
import { loadJob } from '../dist/leaks/job.js';
import { withResident } from '../dist/leaks/resident.js';

const supported = ['win32', 'linux', 'darwin'].includes(process.platform);
const available = (bin, args) =>
  spawnSync(bin, args, { stdio: 'ignore', timeout: 4000, windowsHide: true }).status === 0;
const python = ['python', 'python3'].find((bin) =>
  available(bin, ['-I', '-c', 'import sys; sys.exit(sys.version_info < (3,9))']),
);
const php = available('php', ['-n', '-v']);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fast resident '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(dir, 'service');
  mkdirSync(root);
  const env = { ...process.env, FAST_ANYTHING_HOME: join(dir, 'state') };
  delete env.PHP_CLI_SERVER_WORKERS;
  const write = (path, data) =>
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
  function scenario(start, expect = { text: 'ok' }) {
    write('fast-service.json', {
      start,
      iterations: 1,
      warmup: 1,
      requests: [{ name: 'read', path: '/read', expect }],
    });
  }
  function check(...args) {
    const done = spawnSync(
      process.execPath,
      [resolve('dist/cli.js'), 'leaks', '--json', '--cwd', root, ...args],
      {
        env,
        encoding: 'utf8',
        timeout: 45000,
        windowsHide: true,
      },
    );
    assert.ifError(done.error);
    assert.ok(done.stdout, done.stderr);
    assert.doesNotMatch(done.stdout + done.stderr, /PRIVATE_TOKEN/);
    return { ...JSON.parse(done.stdout), code: done.status };
  }
  return { root, env, write, scenario, check };
}

test('direct executable selection rejects common launchers and does not silently change a managed probe', (t) => {
  const { root, scenario } = fixture(t);
  const select = (start, options = {}) => {
    scenario(start);
    return loadJob(root, options).runtime;
  };
  assert.equal(select(['node', 'server.mjs']), 'node');
  assert.equal(select(['python3.12', '-m', 'pkg.service']), 'python');
  assert.equal(select(['./service']), 'resident');
  assert.equal(select(['java', '-jar', 'app.jar']), 'resident');
  assert.equal(select(['dotnet', 'Server.dll']), 'resident');
  assert.equal(select(['python', 'server.py'], { resident: true }), 'resident');
  assert.equal(select(['node', 'server.mjs'], { resident: true }), 'resident');
  for (const start of [
    ['npm', 'start'],
    ['C:\\bin\\npm.cmd', 'run', 'start'],
    ['go', 'run', '.'],
    ['cargo', 'run'],
    ['sh', 'server.sh'],
    ['dotnet', 'run'],
    ['node', 'tools/npm-cli.js', 'start'],
    ['python', '-m', 'gunicorn', 'pkg.app'],
    ['python', '-m', 'uvicorn', 'app', '--reload'],
    ['node', '--watch', 'server.mjs'],
    ['python', 'server.py', '--workers=2'],
  ]) {
    for (const resident of [true, false])
      assert.throws(() => select(start, { resident }), /single server directly/);
  }
  assert.throws(
    () => loadJob(root, { focus: 'handler.js::read', inputs: 'cases.json', resident: true }),
    /--scenario/,
  );
});

test('a failed native sample stops the check without returning zero', async () => {
  await assert.rejects(
    withResident(0, new AbortController().signal, (_active, read) => read(0)),
    /Current service memory is unavailable/,
  );
});

test('the process counter needs stronger evidence and never attributes sites', () => {
  const points = Array.from({ length: 11 }, (_, seq) => ({
    seq,
    bytes: 1024 + seq * 32768,
    rss: null,
    sites: [{ file: 'unknown', line: 1, bytes: 10 }],
  }));
  assert.equal(analyze(points, 1).status, 'growth');
  assert.equal(analyze(points, 1, true).status, 'stable');
  const growth = analyze(
    points.map((p) => ({ ...p, bytes: p.bytes * 4 })),
    1,
    true,
  );
  assert.equal(growth.status, 'growth');
  assert.deepEqual(growth.sites, []);
});

const server = `import http from 'node:http';
const keep=[];
http.createServer((req,res)=>{
 if(req.url==='/read')keep.push(Buffer.alloc(4*1024*1024,5));
 res.end('ok');
}).listen(Number(process.env.PORT),process.env.HOST);`;

function assertCounter(report) {
  assert.equal(report.mode, 'service');
  assert.equal(report.runtime, 'resident');
  assert.equal(report.counter, process.platform === 'win32' ? 'private' : 'rss');
  assert.equal(report.thresholdBytes, 1024 * 1024);
  assert.deepEqual(report.sites, []);
  assert.equal(report.passes.length, 2);
  for (const pass of report.passes) {
    assert.equal(pass.checkpoints.length, 11);
    for (const sample of pass.checkpoints) {
      assert.ok(Number.isSafeInteger(sample.bytes) && sample.bytes > 0);
      assert.equal(sample.rss, report.counter === 'rss' ? sample.bytes : null);
    }
  }
  assert.doesNotMatch(
    JSON.stringify(report) + renderLeaks(report),
    /garbage collection|heap|allocation site|possible memory leak/i,
  );
}

test(
  'Node --resident follows a growing server across repeated, checked requests',
  { skip: !supported },
  (t) => {
    const { write, scenario, check } = fixture(t);
    write('server.mjs', server);
    scenario([process.execPath, 'server.mjs']);
    const result = check('--scenario', 'fast-service.json', '--resident');
    assert.equal(result.code, 3, JSON.stringify(result));
    assertCounter(result.leaks);
    assert.equal(result.leaks.status, 'growth');
    assert.match(renderLeaks(result.leaks), /Process memory growth/);
  },
);

test('process checks reject wrong, varying and process-dependent responses', { skip: !supported }, (t) => {
  const { write, scenario, check } = fixture(t);
  const start = [process.execPath, 'server.mjs'];
  scenario(start);
  write('server.mjs', server.replace("res.end('ok')", "res.end('PRIVATE_TOKEN')"));
  assert.match(check('--resident').error.message, /body mismatch/);
  scenario(start, {});
  write('server.mjs', server.replace("res.end('ok')", 'res.end(String(keep.length))'));
  assert.match(check('--resident').error.message, /changed between batches/);
  write('server.mjs', server.replace("res.end('ok')", 'res.end(String(process.pid))'));
  assert.match(check('--resident').error.message, /changed across fresh processes/);
});

test(
  'an uninstrumented PHP server automatically uses process counters',
  { skip: !supported || !php },
  (t) => {
    const { write, scenario, check } = fixture(t);
    write('index.php', "<?php echo 'ok';");
    scenario(['php', '-n', '-S', '{host}:{port}', 'index.php']);
    const result = check('--scenario', 'fast-service.json');
    assert.equal(result.code, 0, JSON.stringify(result));
    assertCounter(result.leaks);
    assert.match(result.leaks.reason, /1 MiB.*per request/);
  },
);

test('managed reports disclose the minimum observable growth per call', (t) => {
  const { write, check } = fixture(t);
  write('task.mjs', 'export function read(n){return n}');
  write('cases.json', [[3]]);
  const result = check('--focus', 'task.mjs::read', '--inputs', 'cases.json');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.leaks.thresholdBytes, 128 * 1024);
  assert.match(result.leaks.reason, /128 KiB.*2\.6 KiB per call/);
});

test('Python src imports stay in the snapshot despite an original PYTHONPATH', { skip: !python }, (t) => {
  const { root, env, write, scenario, check } = fixture(t);
  mkdirSync(join(root, 'src', 'pkg'), { recursive: true });
  env.PYTHONPATH = join(root, 'src');
  write('src/pkg/__init__.py', '');
  write(
    'src/pkg/store.py',
    `from pathlib import Path
keep=[]
def save():
    Path(__file__).with_name('marker').touch()
    keep.append(bytearray(262144))
`,
  );
  write(
    'src/pkg/api.py',
    `from pkg.store import save
assert __package__ == "pkg"
def handle(n):
    save()
    return n
`,
  );
  write('cases.json', [[3]]);
  const marker = join(root, 'src', 'pkg', 'marker');
  const result = check('--focus', 'src/pkg/api.py::handle', '--inputs', 'cases.json');
  assert.equal(result.leaks?.status, 'growth', JSON.stringify(result));
  assert.ok(result.leaks.sites.some((s) => s.file === 'src/pkg/store.py'));
  assert.ok(!existsSync(marker));

  write(
    'src/pkg/service.py',
    `import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import TCPServer
from pkg.store import save
# Keep the loopback fixture independent from the runner's name resolver.
class LoopbackHTTPServer(HTTPServer):
    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name,self.server_port=self.server_address[:2]
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        save()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'ok')
LoopbackHTTPServer((os.environ['HOST'], int(os.environ['PORT'])), Handler).serve_forever()
`,
  );
  scenario([python, '-m', 'pkg.service']);
  const service = check('--scenario', 'fast-service.json');
  assert.equal(service.leaks?.status, 'growth', JSON.stringify(service));
  assert.ok(service.leaks.sites.some((s) => s.file === 'src/pkg/store.py'));
  assert.ok(!existsSync(marker));
  if (supported) {
    const processReport = check('--scenario', 'fast-service.json', '--resident');
    assert.ok(processReport.leaks, JSON.stringify(processReport.error));
    assertCounter(processReport.leaks);
    assert.ok(!existsSync(marker));
  }
});
