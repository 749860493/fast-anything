import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { pythonProbe } from '../dist/leaks/python.js';

const base = fileURLToPath(new URL('../target/python-leaks/', import.meta.url));
const python = ['python', 'python3'].find(
  (bin) =>
    spawnSync(bin, ['-c', 'import sys; sys.exit(sys.version_info < (3, 9))'], {
      timeout: 5000,
      windowsHide: true,
    }).status === 0,
);
const options = { skip: python ? false : 'requires Python 3.9+' };

function setup(t) {
  mkdirSync(base, { recursive: true });
  const temp = mkdtempSync(join(base, 'probe è '));
  t.after(() => rmSync(temp, { force: true, recursive: true, maxRetries: 5 }));
  const cwd = join(temp, 'project');
  const dir = temp;
  mkdirSync(cwd);
  const probe = join(dir, 'probe.py');
  writeFileSync(probe, pythonProbe);
  const opts = {
    cwd,
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', FAST_LEAK_DIR: dir },
  };
  const read = (file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const reply = (seq) => {
    const data = read(`reply-${seq}.json`);
    assert.deepEqual(Object.keys(data).sort(), ['bytes', 'rss', 'seq', 'sites']);
    assert.equal(data.seq, seq);
    assert.ok(Number.isSafeInteger(data.bytes) && data.bytes > 0);
    assert.ok(data.rss === null || (Number.isSafeInteger(data.rss) && data.rss > 0));
    return data;
  };
  function job(source, changes = {}, failure) {
    writeFileSync(join(cwd, 'worker.py'), source);
    writeFileSync(
      join(dir, 'job.json'),
      JSON.stringify({
        file: 'worker.py',
        name: 'work',
        inputs: [[]],
        iterations: 1,
        ...changes,
      }),
    );
    const result = spawnSync(python, [probe], { ...opts, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.equal(result.status, failure ? 1 : 0);
    if (failure) {
      assert.deepEqual(read('failed.json'), { error: failure });
      assert.equal(existsSync(join(dir, 'reply-10.json')), false);
      rmSync(join(dir, 'failed.json'));
      return;
    }
    const replies = Array.from({ length: 11 }, (_, i) => reply(i));
    for (const data of replies.slice(0, -1)) assert.deepEqual(data.sites, []);
    return replies;
  }
  return { cwd, dir, probe, opts, reply, job };
}

test('Python replays fresh async inputs, counts all calls and reports live growth', options, (t) => {
  const { job } = setup(t);
  const data = job(
    `import asyncio
kept = []
async def work(item):
    await asyncio.sleep(0)
    kept.append(bytearray(65536))
    item["tags"].append("local")
    print(item)
    return item
`,
    { inputs: [[{ tags: ['private'] }], [{ tags: [] }]], iterations: 2 },
  );
  const expected = 10 * 2 * 2 * 65536;
  assert.ok(data[10].bytes - data[0].bytes >= expected - 32768);
  assert.ok(data[10].bytes - data[0].bytes < expected + 128 * 1024);
  const [site] = data[10].sites;
  assert.deepEqual(site, { file: 'worker.py', line: 5, bytes: site.bytes });
  assert.ok(site.bytes >= expected);
  assert.equal(JSON.stringify(data).includes('private'), false);
});

test('Python ignores discarded temporaries and stops despite a pending user timer', options, (t) => {
  const { job } = setup(t);
  const data = job(
    `from threading import Timer
cache = {}
Timer(60, lambda: None).start()
def work(number):
    cache.setdefault(number, bytearray(256 * 1024))
    return None
`,
    { inputs: [[-1], [1]], iterations: 3 },
  );
  assert.ok(Math.abs(data[10].bytes - data[0].bytes) < 64 * 1024);
  assert.ok(data[10].sites.every((site) => site.bytes < 16384));
});

test(
  'Python ranks the eight largest live project sites and excludes dependencies and parent files',
  options,
  (t) => {
    const { job, cwd } = setup(t);
    for (const dir of ['.venv', 'node_modules', '../outside']) {
      mkdirSync(join(cwd, dir));
      writeFileSync(
        join(cwd, dir, 'library.py'),
        'keep = []\ndef grow(): keep.append(bytearray(131072))\n',
      );
    }
    mkdirSync(join(cwd, 'pkg'));
    writeFileSync(join(cwd, 'pkg', '__init__.py'), '');
    const lines = Array.from({ length: 10 }, (_, i) => `    keep.append(bytearray(${(i + 1) * 8192}))`);
    writeFileSync(join(cwd, 'pkg', 'core.py'), `keep = []\ndef grow():\n${lines.join('\n')}\n`);
    const replies = job(`import runpy
from pkg.core import grow
external = [runpy.run_path(d + "/library.py")["grow"] for d in [".venv", "node_modules", "../outside"]]
def work():
    for call in external:
        call()
    grow()
`);
    const sites = replies[10].sites;
    assert.equal(sites.length, 8);
    for (const [i, site] of sites.entries()) {
      assert.equal(site.file, 'pkg/core.py');
      assert.equal(site.line, 12 - i);
      assert.ok(site.bytes >= (10 - i) * 10 * 8192);
      if (i > 0) assert.ok(site.bytes < sites[i - 1].bytes);
    }
  },
);

test('Python stops sustained growth between calls without waiting for a full batch', options, (t) => {
  const { job, probe, dir } = setup(t);
  // Use the same probe with a 512 KiB ceiling so tests can run on small machines.
  const smaller = pythonProbe.replace('cap = 256 * 1024 * 1024', 'cap = 512 * 1024');
  assert.notEqual(smaller, pythonProbe);
  writeFileSync(probe, smaller);
  job(
    `keep = []
def work():
    if len(keep) == 7:
        raise RuntimeError("missed the limit")
    keep.append(bytearray(200 * 1024 if len(keep) >= 4 else 0))
`,
    { iterations: 4 },
    'probe',
  );
  assert.ok(existsSync(join(dir, 'reply-0.json')));
  assert.ok(!existsSync(join(dir, 'reply-1.json')));
});

test('Python fails privately on changing outputs, target errors and lossy JSON', options, (t) => {
  const { job } = setup(t);
  job('import tracemalloc\ndef work(): tracemalloc.clear_traces()\n', {}, 'probe');
  job(
    `state = False
def work():
    global state
    state = not state
    return state
`,
    { iterations: 2 },
    'unstable',
  );
  for (const body of [
    'raise RuntimeError("private message")',
    'return {1: "not a JSON key"}',
    'return float("inf")',
    'return "x" * (1024 * 1024)',
  ]) {
    job(`def work():\n    print("private")\n    ${body}\n`, {}, 'target');
  }
});

test('Python refuses malformed jobs before executing project code', options, (t) => {
  const { job, cwd } = setup(t);
  for (const invalid of [
    { file: '../worker.py' },
    { file: join(cwd, 'worker.py') },
    { inputs: [] },
    { inputs: [42] },
    { inputs: [[1], [1]] },
    { inputs: [Array(33).fill(0)] },
    { inputs: [['x'.repeat(128 * 1024)]] },
    { inputs: Array.from({ length: 17 }, (_, i) => [i]) },
    { inputs: [[1], [2]], iterations: 501 },
    { iterations: true },
    { iterations: 0 },
  ]) {
    job('open("executed", "w").close()\n', invalid, 'probe');
  }
  assert.equal(existsSync(join(cwd, 'executed')), false);
});

async function waitFor(child, path) {
  const end = Date.now() + 10000;
  while (!existsSync(path)) {
    assert.equal(child.exitCode, null, 'service exited early');
    assert.ok(Date.now() < end, 'service did not respond');
    await sleep(20);
  }
}

for (const module of [false, true]) {
  test(
    `Python serves checkpoints for ${module ? '-m' : 'script'} with the original import path and argv`,
    options,
    async (t) => {
      const { cwd, dir, probe, opts, reply } = setup(t);
      const pkg = join(cwd, 'pkg');
      mkdirSync(pkg);
      writeFileSync(join(pkg, '__init__.py'), '');
      writeFileSync(join(pkg, 'sibling.py'), 'token = "ready"\n');
      const imports = module ? 'from .sibling import token' : 'from sibling import token';
      writeFileSync(
        join(pkg, 'service.py'),
        `import sys, time
from pathlib import Path
${imports}
assert __name__ == "__main__"
assert Path(sys.argv[0]).resolve() == Path("pkg/service.py").resolve()
assert sys.argv[1:] == ["custom argument", "--test"]
Path(token).touch()
kept = []
while not Path("stop").exists():
    if not kept and Path("grow").exists():
        kept.append(bytearray(512 * 1024))
        Path("grown").touch()
    time.sleep(0.01)
`,
      );
      const args = module ? ['-m', 'pkg.service'] : ['pkg/service.py'];
      const child = spawn(python, [probe, ...args, 'custom argument', '--test'], {
        ...opts,
        stdio: 'ignore',
      });
      const done = once(child, 'exit');
      const request = (value) => {
        const temp = join(dir, 'pending');
        writeFileSync(temp, JSON.stringify(value));
        renameSync(temp, join(dir, 'request-' + Number(value.seq) + '.json'));
      };
      try {
        await waitFor(child, join(cwd, 'ready'));
        request({ seq: true, final: false });
        await sleep(100);
        assert.equal(existsSync(join(dir, 'reply-1.json')), false);
        rmSync(join(dir, 'request-1.json'));
        request({ seq: 0, final: false });
        const first = join(dir, 'reply-0.json');
        await waitFor(child, first);
        const base = reply(0);
        assert.deepEqual(base.sites, []);
        rmSync(first);
        writeFileSync(join(cwd, 'grow'), '');
        await waitFor(child, join(cwd, 'grown'));
        await sleep(120);
        assert.equal(existsSync(first), false);
        request({ seq: 1, final: true });
        await waitFor(child, join(dir, 'reply-1.json'));
        const final = reply(1);
        assert.ok(final.bytes > base.bytes + 450 * 1024);
        assert.equal(final.sites[0].file, 'pkg/service.py');
        assert.equal(final.sites[0].line, 11);
        assert.ok(final.sites[0].bytes >= 512 * 1024);
        writeFileSync(join(cwd, 'stop'), '');
        assert.deepEqual(await done, [0, null]);
      } finally {
        if (child.exitCode === null) child.kill();
        await done;
      }
    },
  );
}
