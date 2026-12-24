import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const cli = resolve('dist/cli.js');
const python = ['python', 'python3'].find(
  (bin) =>
    spawnSync(bin, ['-I', '-c', 'import sys; sys.exit(sys.version_info < (3, 9))'], {
      windowsHide: true,
      timeout: 4000,
    }).status === 0,
);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fast leaks è ')),
    root = join(dir, 'app'),
    home = join(dir, 'measurements');
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env, FAST_ANYTHING_HOME: home };
  const write = (path, data) =>
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
  const command = (...args) => [cli, 'leaks', '--json', '--cwd', root, ...args];
  const check = (...args) => {
    const done = spawnSync(process.execPath, command(...args), {
      encoding: 'utf8',
      env,
      timeout: 40000,
      windowsHide: true,
    });
    assert.ifError(done.error);
    assert.ok(done.stdout, done.stderr);
    assert.doesNotMatch(done.stdout + done.stderr, /PRIVATE_TOKEN/);
    const files = existsSync(home) ? readdirSync(home, { recursive: true }) : [];
    assert.ok(
      !files.some((s) => /probe-|pass-|job\.json|reply-\d+\.json|\.lock$/.test(s)),
      JSON.stringify(files.slice(0, 8)),
    );
    return { ...JSON.parse(done.stdout), code: done.status };
  };
  return { dir, root, env, write, home, command, check };
}
test('real function checks preserve the source, compare independent processes and avoid storing user inputs', (t) => {
  const { write, root, check, home } = fixture(t);
  const source = `import fs from 'node:fs';
  const keep=[];
  export async function processOne(n){fs.writeFileSync('side-effect','PRIVATE_TOKEN');keep.push(new Array(65536).fill(42));return n}
  export function stable(n){return n.length}
  export function unstable(){return process.pid}
  export function fail(){throw new Error('PRIVATE_TOKEN')}
  `;
  write('handler.mjs', source);
  write('cases.json', [['PRIVATE_TOKEN']]);
  write('fast-leaks.json', {
    file: 'handler.mjs',
    name: 'processOne',
    iterations: 2,
    inputs: [['PRIVATE_TOKEN']],
  });
  const result = check();
  assert.equal(result.code, 3, JSON.stringify(result.error));
  assert.equal(result.leaks.status, 'growth');
  assert.ok(result.leaks.growthBytes > 8 * 2 ** 20);
  assert.ok(result.leaks.passes.every((x) => x.checkpoints.length === 11 && x.status === 'growth'));
  assert.ok(result.leaks.sites.some((site) => site.file === 'handler.mjs' && site.bytes > 0));
  assert.ok(!existsSync(join(root, 'side-effect')));
  assert.equal(readFileSync(join(root, 'handler.mjs'), 'utf8'), source);
  const focused = (name) => check('--focus', 'handler.mjs::' + name, '--inputs', 'cases.json');
  assert.equal(focused('stable').code, 0);
  assert.match(focused('unstable').error.message, /across fresh processes/);
  assert.match(focused('fail').error.message, /replay the function/);
  const path = readdirSync(home, { recursive: true }).find((x) => x.endsWith('recent-checks.json'));
  assert.ok(path);
  const store = readFileSync(join(home, path), 'utf8');
  assert.doesNotMatch(store, /PRIVATE_TOKEN|cases\.json|results\.json/);
  assert.equal(JSON.parse(store).length, 2);
});
test('Python async function distinguishes bounded and growing references', { skip: !python }, (t) => {
  const { write, check } = fixture(t);
  write(
    'tasks.py',
    'keep=[]\nasync def growing(n):\n keep.append(bytearray(262144))\n return n\nasync def bounded(n):\n keep[:]=[bytearray(262144)]\n return n\n',
  );
  write('cases.json', [[1], [2]]);
  const run = (name) => check('--focus', 'tasks.py::' + name, '--inputs', 'cases.json');
  const growth = run('growing');
  assert.equal(growth.leaks?.status, 'growth', JSON.stringify(growth.error));
  assert.equal(growth.leaks.runtime, 'python');
  assert.equal(growth.leaks.sites[0].file, 'tasks.py');
  assert.equal(run('bounded').leaks.status, 'stable');
});
function scenario(start) {
  return {
    start,
    warmup: 1,
    iterations: 2,
    concurrency: 2,
    timeoutMs: 26000,
    requests: [
      { name: 'read', path: '/read', headers: { 'X-Test': 'PRIVATE_TOKEN' }, expect: { text: 'ok' } },
    ],
  };
}
test('two local Node servers settle ordered concurrent requests and compare their output', (t) => {
  const { write, check } = fixture(t);
  const server = `import http from 'node:http';
  const keep=[];
  http.createServer((req,res)=>{
    if(req.url==='/read')keep.push(new Array(65536).fill(42));
    res.end('ok');
  }).listen(Number(process.env.PORT),process.env.HOST);`;
  write('server.mjs', server);
  const config = scenario([process.execPath, 'server.mjs']);
  write('fast-service.json', config);
  const result = check();
  assert.equal(result.leaks?.status, 'growth', JSON.stringify(result.error));
  assert.equal(result.leaks.mode, 'service');
  assert.equal(result.leaks.callsPerBatch, 2);
  write('server.mjs', server.replace("res.end('ok')", "res.end('PRIVATE_TOKEN')"));
  const mismatch = check('--scenario', 'fast-service.json');
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.error.message, /body mismatch/);
  write('fast-service.json', { ...config, start: ['npm', 'run', 'start'] });
  assert.match(check().error.message, /single server/);
  write('fast-service.json', { ...config, iterations: 980 });
  assert.match(check().error.message, /10,000/);
});
test('a direct Python HTTP server reports retained growth with tracemalloc', { skip: !python }, (t) => {
  const { write, check } = fixture(t);
  write(
    'server.py',
    `from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import TCPServer
import os
# The fixture uses a numeric loopback address. A reverse DNS lookup in
# HTTPServer.server_bind can block readiness on a hosted macOS machine.
class LoopbackHTTPServer(HTTPServer):
 def server_bind(self):
  TCPServer.server_bind(self)
  self.server_name,self.server_port=self.server_address[:2]
keep=[]
class Handler(BaseHTTPRequestHandler):
 def do_GET(self):
  if self.path=='/read': keep.append(bytearray(524288))
  self.send_response(200)
  self.send_header('Content-Length','2')
  self.end_headers()
  self.wfile.write(b'ok')
LoopbackHTTPServer((os.environ['HOST'],int(os.environ['PORT'])),Handler).serve_forever()
`,
  );
  write('test-service.json', scenario([python, 'server.py']));
  const result = check('--scenario', 'test-service.json');
  assert.equal(result.leaks?.status, 'growth', JSON.stringify(result.error));
  assert.equal(result.leaks.runtime, 'python');
  assert.ok(result.leaks.sites.some((site) => site.file === 'server.py'));
});
test('malformed targets and duplicate or excessive batches fail before running code', (t) => {
  const { write, check } = fixture(t);
  write('app.cjs', 'throw new Error("PRIVATE_TOKEN")');
  const base = { file: 'app.cjs', name: 'read', inputs: [[1], [2]] };
  for (const x of [
    { file: '../outside.cjs' },
    { inputs: [[], []] },
    { inputs: new Array(17).fill([]) },
    { iterations: 501 },
    { name: 'bad path' },
    { inputs: [[1e10]], unknown: true },
  ]) {
    write('fast-leaks.json', { ...base, ...x });
    assert.equal(check().code, 1);
  }
  assert.equal(check('--focus', 'app.cjs::target').code, 1);
  assert.equal(check('--scenario', 'x', '--inputs', 'y', '--focus', 'a::b').code, 1);
});
test(
  'interrupting the CLI cancels a real child and removes the private copies',
  { timeout: 26000 },
  async (t) => {
    const { dir, write, command, env, home } = fixture(t);
    const pidfile = join(dir, 'child.pid');
    write(
      'hang.cjs',
      `exports.work=async()=>{require('node:fs').writeFileSync(` +
        JSON.stringify(pidfile) +
        `,String(process.pid));await new Promise(r=>setTimeout(r,20000));return 1};`,
    );
    write('fast-leaks.json', { file: 'hang.cjs', name: 'work', inputs: [[]] });
    // On Windows child.kill('SIGINT') terminates Node without dispatching
    // Ctrl+C. Deliver the event through test-only IPC on that platform.
    const windows = process.platform === 'win32';
    const args = command();
    if (windows) {
      const hook = "process.once('message', () => process.emit('SIGINT'))";
      args.unshift('--import', 'data:text/javascript,' + encodeURIComponent(hook));
    }
    const child = spawn(process.execPath, args, {
      windowsHide: true,
      env,
      stdio: windows ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    child.stdout.resume();
    child.stderr.resume();
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    for (let i = 0; i < 200 && !existsSync(pidfile); i++) await wait(50);
    assert.ok(existsSync(pidfile));
    const pid = Number(readFileSync(pidfile, 'utf8'));
    if (windows) child.send('interrupt');
    else child.kill('SIGINT');
    const [code] = await closed;
    assert.equal(code, 130);
    assert.throws(
      () => process.kill(pid, 0),
      (e) => e.code === 'ESRCH',
    );
    assert.ok(
      !readdirSync(home, { recursive: true }).some((x) => x.includes('probe-') || x.includes('pass-')),
    );
  },
);
