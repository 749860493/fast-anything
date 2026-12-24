import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalogPython, transformPython } from '../dist/python/index.js';

const example = fileURLToPath(new URL('../examples/v4-memory-python/', import.meta.url));
const base = fileURLToPath(new URL('../target/memory-python/', import.meta.url));
const python = ['python', 'python3'].find(
  (bin) =>
    spawnSync(bin, ['-I', '-S', '-c', 'import ast, tracemalloc'], {
      windowsHide: true,
      timeout: 5000,
    }).status === 0,
);
const options = { skip: python ? false : 'requires Python with tracemalloc' };
const symbol = { file: 'irrigation.py', name: 'water_ml', line: 1 };
const source = readFileSync(join(example, symbol.file), 'utf8');

function run(cwd, ...args) {
  return execFileSync(python, ['-B', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
}

test(
  'greenhouse water forecast preserves each zone and reduces peak traced allocations',
  options,
  async (t) => {
    const hot = [{ symbol, known: true, sampled: true, self: 1 }];
    await catalogPython({ hot }, example);
    const [rule] = hot[0].rewrites;
    assert.equal(rule.id, 'python-range');
    const text = await transformPython(source, symbol, rule);
    assert.match(text, /for second in \(range\(seconds\) if type\(seconds\) is int/);
    assert.equal(await transformPython(text, symbol, rule), undefined);

    mkdirSync(base, { recursive: true });
    const candidate = mkdtempSync(join(base, 'irrigation-'));
    t.after(() => rmSync(candidate, { recursive: true, force: true, maxRetries: 4 }));
    cpSync(example, candidate, { recursive: true });
    writeFileSync(join(candidate, symbol.file), text);

    // Independent calculation from 56 complete watering cycles per week.
    const expected = {
      weekly_ml_by_zone: Array.from({ length: 12 }, (_, i) => 56 * (30 * 35 + (90 + i * 15) * 12)),
    };
    const probe = `import tracemalloc
from irrigation import water_ml
tracemalloc.start()
volume = water_ml(86_400, 60)
print([volume, tracemalloc.get_traced_memory()[1]])
`;
    const peaks = [example, candidate].map((cwd) => {
      assert.equal(run(cwd, 'check.py'), '');
      assert.deepEqual(JSON.parse(run(cwd, 'report.py')), expected);
      const [volume, peak] = JSON.parse(run(cwd, '-c', probe));
      assert.equal(volume, 8 * (30 * 35 + 60 * 12));
      return peak;
    });
    // A runtime can reuse all of the optimized loop's short-lived integers.
    assert.ok(
      peaks[0] > 86_400 * 4 && peaks[1] >= 0 && peaks[1] < peaks[0] * 0.2,
      `unexpected traced peaks ${peaks}`,
    );
  },
);

const plain = `def water_ml(stop):
    total = 0
    for i in list(range(stop)):  # interval
        total += i
    return total
`;
const direct = (text) => transformPython(text, symbol, { id: 'python-range', line: 3 });

test(
  'Python range keeps integer order, custom index calls, invalid bounds and overflow',
  options,
  async () => {
    const text = await direct(plain);
    assert.match(text, /else list\(range\(stop\)\)\):  # interval/);
    const probe = `
class Index:
    def __index__(self):
        print("read index")
        return 7
class Failing:
    def __index__(self):
        print("bad index")
        raise LookupError("invalid index")
class Derived(int):
    def __le__(self, value): raise AssertionError("compared a subclass")
    def __ge__(self, value): raise AssertionError("compared a subclass")
for stop in (0, 1, 10, -5, True, 1.5, None, 10**80, Derived(3), Index(), Failing()):
    try:
        print(water_ml(stop))
    except (TypeError, OverflowError, LookupError) as error:
        print(type(error).__name__, str(error))
`;
    const before = run(example, '-I', '-S', '-c', plain + probe);
    assert.match(before, /OverflowError/);
    assert.match(before, /read index\r?\n21/);
    assert.equal(run(example, '-I', '-S', '-c', text + probe), before);
    const literal = plain.replace('range(stop)', 'range(1_000)').replaceAll('\n', '\r\n');
    assert.equal(await direct(literal), literal.replace('list(range(1_000))', 'range(1_000)'));
  },
);

test('Python range declines ambiguous bounds, identity checks and shadowed builtins', options, async () => {
  for (const unsafe of [
    plain.replace('range(stop)', 'range(next_stop())'),
    plain.replace('range(stop)', 'range(4_000_001)'),
    plain.replace('range(stop)', 'range(True)'),
    plain.replace('range(stop)', 'range(0, stop, 2)'),
    plain.replace('list(range(stop))', 'list(other(stop))'),
    plain.replace('for i', 'for stop'),
    plain.replace('total += i', 'total += id(i)'),
    plain.replace('total += i', 'total += i is stop'),
    plain.replace('total += i', 'total += data[i]'),
    plain.replace('total += i', 'visit(i)'),
    plain.replace('total = 0', 'total = 0; stop = 5'),
    plain.replace('total = 0', 'total = 0; import other as stop'),
    plain.replace('total = 0', 'total = 0; observe(locals())'),
    plain + '\nlist = custom_list\n',
    plain + '\nfrom library import range\n',
    plain + '\nfrom library import *\n',
    plain + '\nint = other\n',
    plain + '\nexec("range = other")\n',
    plain + '\nwater_ml.__globals__["list"] = custom\n',
    plain + '\n__import__("builtins").range = custom\n',
    plain.replace('water_ml(stop)', 'water_ml(stop, type)'),
  ]) {
    assert.equal(await direct(unsafe), undefined, unsafe);
  }
});
