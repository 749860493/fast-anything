import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogPython, transformPython } from '../dist/python/index.js';

const root = mkdtempSync(join(tmpdir(), 'fa-histogram-'));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
const python = ['python', 'python3'].find(
  (exe) => spawnSync(exe, ['-I', '-S', '-c', 'import ast']).status === 0,
);
const check = (title, fn) => test(title, { skip: !python && 'requires Python' }, fn);
const target = (name = 'histogram', line = 1, file = 'lib.py') => ({ file, name, line });
const measured = (symbol = target()) => ({ symbol, sampled: true, known: true, self: 1 });
async function catalog(text, symbol = target()) {
  writeFileSync(join(root, symbol.file), text);
  const hot = [measured(symbol)];
  await catalogPython({ hot }, root);
  return hot[0].rewrites ?? [];
}

// Only these test fixtures are executed. The application analyzer reads ASTs.
function output(source, script, flags = []) {
  return execFileSync(python, ['-I', '-S', '-X', 'utf8', ...flags, '-'], {
    input: source + '\n' + script,
    encoding: 'utf8',
    timeout: 5000,
  });
}
async function compare(source, script, symbol = target()) {
  const [rule] = await catalog(source, symbol);
  assert.equal(rule?.id, 'python-histogram', source);
  const edited = await transformPython(source, symbol, rule);
  assert.ok(edited && edited !== source);
  assert.equal(output(edited, script), output(source, script), edited);
  return edited;
}

const base = `def histogram(values):
    result = {}
    for x in values:
        result[x] = values.count(x)
    return result
`;

// The original and the edited function run in separate interpreters. Keys,
// their order and identity, counts, errors and user-visible calls must match.
const table = String.raw`
import collections
import random
log = []
class Meta(type):
    def __eq__(self, other): raise AssertionError('unsafe type test')
class Custom(metaclass=Meta):
    def __hash__(self): log.append('hash'); return 1
    def __eq__(self, other): log.append('eq'); return True
    def __repr__(self): return 'custom'
class Int(int):
    __hash__ = int.__hash__
    def __eq__(self, other): log.append('int-eq'); return int.__eq__(self, other)
class Str(str): pass
class Items(list):
    def __iter__(self): log.append('iter'); return super().__iter__()
    def count(self, x): log.append('count'); return -1
class Bag:
    def __init__(self, *items): self.items = items
    def __iter__(self): log.append('iter'); return iter(self.items)
    def count(self, x): log.append('count'); return 7
def stream():
    log.append('first'); yield 1
    log.append('second'); yield 2
def show(values):
    log.clear()
    try:
        out = histogram(values)
        print(type(out).__name__, [(type(k).__name__, repr(k), n) for k, n in out.items()])
        if type(values) is list or type(values) is tuple:
            print([next(i for i, v in enumerate(values) if v is k) for k in out])
    except Exception as error:
        print(type(error).__name__, error)
    print(log)
    if hasattr(values, '__next__'):
        print(list(values))

nan = float('nan')
big = 2**61 - 1
first, second = ''.join(['k', 'ey']), ''.join(['ke', 'y'])
for values in (
    [], (), [3, 1, 3, 3, 2, 1], ('b', 'a', 'b'), [b'x', b'', b'x'],
    [True, 1, False, 0, True], [1, True, 0, False], [1, '1', True, 'True', -1, -2, '', 0],
    [0, big, 2 * big, 3 * big, big], ['é', 'e\u0301', '\ud800', '雪', 'é'], [first, second, first],
    [nan, nan, float('nan')], [0.0, -0.0, 0], [1, 1.0, True], [None, None, 1], [(1,), (1,), (True,)],
    [1, [1], 1], [{}, {}], [b'a', 'a', b'a'], [b'1', 1], [1, b'1'], [Custom(), Custom()], [1, Custom()],
    [Int(1), 1, Int(1)], [Str('a'), 'a'], Items([1, 2, 1]), Bag(1, 2, 1), stream(), iter([1, 1]),
    'abcaab', b'abcaab', bytearray(b'abca'), range(3), collections.deque([1, 1, 2]), {1, 2}, {1: 2}, None, 4,
):
    show(values)

rng = random.Random(8128)
pool = [0, 1, 2, True, False, -1, big, -big, '', 'a', 'b', '1', b'', b'a', b'1', 1.0, nan, None, (1,)]
for case in range(300):
    allowed = rng.choice([pool[:8], pool[8:12], pool[:12], pool[12:15], pool])
    values = rng.choices(allowed, k=rng.randrange(12))
    show(tuple(values) if rng.random() < 0.5 else values)
`;

check('counts in one pass and matches the original over a differential table', async () => {
  const [rule] = await catalog(base);
  assert.equal(rule?.id, 'python-histogram');
  assert.equal(rule.strategy, 'algorithm');
  const edited = await compare(base, table);
  assert.match(edited, /result\.get\(x, 0\) \+ 1 if _fa_linear else values\.count\(x\)/);
  // Bytes comparisons become errors here, including on the mixed inputs.
  assert.equal(output(edited, table, ['-bb']), output(base, table, ['-bb']));
  assert.deepEqual(await catalog(edited), []);
  assert.equal(await transformPython(edited, target(), rule), undefined);
  assert.equal(await transformPython(base, target(), { ...rule, line: 99 }), undefined);
});

check('list.count is skipped only for supported exact containers and elements', async () => {
  const probe = String.raw`
import sys
calls = []
def profile(frame, event, arg):
    if event == 'c_call' and arg.__name__ == 'count':
        calls.append(1)
for values in ([1, 2, 1] * 100, ('a', 'b'), [b'x', b'x'], [True, 1, 'a'], [],
               [1.5, 1.5], [b'a', 'a'], [1, None, 1]):
    calls.clear()
    sys.setprofile(profile)
    histogram(values)
    sys.setprofile(None)
    print(len(calls))
`;
  const counts = (source) => output(source, probe).trim().split(/\r?\n/).map(Number);
  const edited = await transformPython(base, target(), (await catalog(base))[0]);
  assert.deepEqual(counts(base), [300, 2, 2, 3, 0, 2, 2, 3]);
  assert.deepEqual(counts(edited), [0, 0, 0, 0, 0, 2, 2, 3]);
});

check('accepts varargs, keyword-only, tab-indented, inline and annotated forms', async () => {
  await compare(
    `def histogram(*values):
    result = {}
    for x in values: result[x] = values.count(x)
    return result
`,
    "print(histogram(3, 'a', 3), histogram(), histogram(1.0, 1))",
  );
  await compare(base.replace('(values)', '(*, values)'), 'print(histogram(values=[2, 2]))');
  await compare(base.replaceAll('    ', '\t'), 'print(histogram((5, 5, 6)))');
  const typed = base
    .replace('(values):', '(values: list[str]) -> dict[str, int]:')
    .replace('result = {}', 'result: dict[str, int] = {}');
  assert.equal((await catalog(typed))[0]?.id, 'python-histogram');
});

check('retains BOM, CRLF, Unicode names, docstrings, comments and neighbors', async () => {
  const text =
    '\ufeff' +
    `class Stats:
    def histogram(self, values):
        """Frequenze."""
        result = {}
        # conta ©
        for città in values:
            result[città] = values.count(città)  # per elemento
        return result

def other(): return '雪'
`.replaceAll('\n', '\r\n');
  const guard = [
    '_fa_linear = (type(values) is list or type(values) is tuple) and (',
    '    all(type(_fa_value) is str or type(_fa_value) is int or type(_fa_value) is bool',
    '        for _fa_value in values) or',
    '    all(type(_fa_value) is bytes for _fa_value in values))',
  ]
    .map((line) => '        ' + line)
    .join('\r\n');
  const symbol = target('Stats.histogram', 2);
  const [rule] = await catalog(text, symbol);
  assert.equal(rule?.id, 'python-histogram');
  assert.equal(
    await transformPython(text, symbol, rule),
    text
      .replace('        for città', guard + '\r\n        for città')
      .replace(
        '= values.count(città)',
        '= result.get(città, 0) + 1 if _fa_linear else values.count(città)',
      ),
  );
});

check('rejects near misses, shadowing, side effects and already optimized loops', async () => {
  const changes = [
    ['result = {}', 'result = dict()'],
    ['result = {}', 'result = {0: 0}'],
    ['result = {}', 'result = shared'],
    ['result = {}', 'result = {}\n    log(result)'],
    ['    return result', '    log(result)\n    return result'],
    ['    return result', '    else:\n        pass\n    return result'],
    ['return result', 'return result.items()'],
    ['(values)', '(data)'],
    ['(values)', '(values, result)'],
    ['(values)', '(values, x)'],
    ['(values)', '(values, type)'],
    ['(values)', '(values, _fa_linear)'],
    ['for x in values', 'for x in values[:]'],
    ['for x in values', 'for x in sorted(values)'],
    ['for x in values', 'for x, y in values'],
    ['values.count(x)', 'values.count(x) + 1'],
    ['values.count(x)', 'values.count(x, 0)'],
    ['values.count(x)', 'values.index(x)'],
    ['values.count(x)', 'values.count(result)'],
    ['values.count(x)', 'other.count(x)'],
    ['values.count(x)', 'values.count(\n            x)'],
    ['values.count(x)', 'values.count(x)\n        log(x)'],
    ['values.count(x)', 'result.get(x, 0) + 1'],
    ['result[x] =', 'result[x] +='],
    ['result[x] =', 'result[str(x)] ='],
    ['result[x] =', 'other[x] ='],
    ['result[x] =', 'result[x] = last ='],
    // Already counts each distinct value once: C-speed scans can win here.
    ['        result[x]', '        if x not in result:\n            result[x]'],
    ['def ', '@compiled\ndef '],
    ['def ', 'async def '],
  ];
  const cases = changes.map(([from, to]) => base.replace(from, to));
  assert.ok(cases.every((source) => source !== base));
  cases.push(base.replaceAll('x', 'values'), base.replaceAll('x', 'result'), base + base);
  for (const line of [
    ...['type', 'list', 'tuple', 'int', 'str', 'bytes', 'bool', 'all'].map((n) => n + ' = custom'),
    '_fa_value = 0',
    'from helpers import *',
    'import builtins',
    'setattr(module, name, value)',
  ])
    cases.push(base + line + '\n');
  // A syntax error would make its rejection meaningless.
  output('', `import ast\nfor source in ${JSON.stringify(cases)}: ast.parse(source)`);
  // The last row is a control: an analyzer failure must not look like rejection.
  cases.push(base + 'other = 1\n');
  const hot = cases.map((source, i) => {
    const symbol = target('histogram', 1, 'case' + i + '.py');
    writeFileSync(join(root, symbol.file), source);
    return measured(symbol);
  });
  await catalogPython({ hot }, root);
  assert.equal(hot.at(-1).rewrites?.[0]?.id, 'python-histogram');
  for (const [i, h] of hot.slice(0, -1).entries()) assert.equal(h.rewrites, undefined, cases[i]);
});
