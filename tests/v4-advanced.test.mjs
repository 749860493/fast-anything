import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { stripTypeScriptTypes } from 'node:module';
import { transform } from '../dist/ts/rewrites.js';

const rewrite = (text, file = 'src/feature.ts') => transform(text, { name: 'select', line: 1, file });
const load = (text) =>
  Function("'use strict';\n" + stripTypeScriptTypes(text, { mode: 'strip' }) + '\nreturn select')();
const run = (fn, args) => {
  try {
    return { value: fn(...args) };
  } catch (error) {
    return { error: error.name };
  }
};
// Use fresh inputs for both versions to catch accidental mutation.
function check(source, id, cases) {
  const patch = rewrite(source);
  assert.equal(patch?.rule.id, id, source);
  const before = load(source),
    after = load(patch.source);
  cases.forEach((make, i) => {
    const expected = run(before, make()),
      actual = run(after, make());
    assert.deepEqual(actual, expected, 'case ' + i + '\n' + patch.source);
    if (expected.value && !Array.isArray(expected.value))
      assert.deepEqual(Object.keys(actual.value), Object.keys(expected.value));
  });
  return { before, after, source: patch.source };
}

test('appends to a private reduce accumulator, keeping custom reducers on the copying path', () => {
  const source = `function select(rows: number[]) {
  return rows.reduce((acc: number[], row) => [...acc, row * 2], [] as number[]);
}`;
  const custom = () => {
    const seen = [];
    return {
      reduce(callback, initial) {
        let acc = initial;
        for (const row of [1, 2, 3]) seen.push((acc = callback(acc, row, 0, this)));
        return seen;
      },
    };
  };
  const { after } = check(source, 'reduce-append', [
    () => [[]],
    () => [[1, 2, 3]],
    () => [[, 1, , NaN, -0]],
    () => [custom()],
    () => [null],
  ]);
  const input = [1, 2];
  assert.notEqual(after(input), input);
  assert.deepEqual(input, [1, 2]);
});

test('handles conditional, flattening and concat appends', () => {
  check(
    `function select(rows: string[]) {
  return rows.reduce((acc: string[], row) => acc.includes(row) ? acc : [...acc, row], [] as string[]);
}`,
    'reduce-append',
    [() => [['a', 'b', 'a']], () => [[NaN, NaN, undefined]]],
  );
  check(
    `function select(rows: any[]) {
  return rows.reduce((all: string[], row) => [...all, ...row.tags, row.name], [] as string[]);
}`,
    'reduce-append',
    [() => [[{ tags: ['a', , 'b'], name: 'x' }]], () => [[{ tags: 'hi', name: 'y' }]], () => [[{}]]],
  );
  const { source } = check(
    `function select(map: Record<string, number>) {
  return Object.values(map).reduce((acc: number[], n) => acc.concat([n]), [] as number[]);
}`,
    'reduce-append',
    [() => [{}], () => [{ a: 1, b: 2 }]],
  );
  assert.ok(!source.includes('reducedArray'));
});

test('updates keyed accumulators without invoking inherited setters', () => {
  check(
    `function select(rows: {key: string, n: number}[]) {
  return rows.reduce((acc, row) => ({ ...acc, [row.key]: row.n }), {} as Record<string, number>);
}`,
    'reduce-assign',
    [
      () => [[]],
      () => [['__proto__', 'constructor', 'b', '2', '1', 'b', 'toString'].map((key, n) => ({ key, n }))],
    ],
  );
  check(
    `function select(rows: string[]) {
  return rows.reduce((acc: Record<string, any>, row) => {
    const key = row.toLowerCase()
    return { ...acc, [key]: (acc[key] || 0) + 1 }
  }, {});
}`,
    'reduce-assign',
    [() => [['A', 'a', 'constructor', '__proto__']], () => [[null]]],
  );
});

test('pushes into group buckets in reduce statements and spread expressions', () => {
  const rows = () => [
    [
      { k: 'a', v: 1 },
      { k: 'b', v: 2 },
      { k: 'a', v: 3 },
    ],
  ];
  const bad = ['constructor', '__proto__', 'toString'].map((k) => () => [[{ k, v: 1 }]]);
  check(
    `function select(rows: {k: string, v: number}[]) {
  return rows.reduce((acc, row) => {
    acc[row.k] = [...(acc[row.k] || []), row.v];
    return acc;
  }, {} as Record<string, number[]>);
}`,
    'group-bucket',
    [rows, ...bad],
  );
  const { after } = check(
    `function select(rows: any[]) {
  return rows.reduce((acc, row) => ({ ...acc, [row.k]: [...(acc[row.k] ?? []), row] }), {});
}`,
    'group-bucket',
    [rows, ...bad],
  );
  const item = { k: 'x' };
  assert.equal(after([item]).x[0], item);
  assert.notEqual(after([item]).x, after([item]).x);
  check(
    `function select(rows: string[]) {
  return rows.reduce((acc, row) => {
    if (!acc.has(row)) acc.set(row, [])
    acc.set(row, [...acc.get(row), row])
    return acc
  }, new Map<string, string[]>());
}`,
    'group-bucket',
    [() => [['a', 'b', 'a']]],
  );
});

test('groups inside loops without leaving a partial bucket behind', () => {
  const read = (n) => () => n;
  const fail = () => {
    throw new Error('expected');
  };
  check(
    `function select(rows: {k: string, read: () => number}[]) {
  const groups = new Map<string, number[]>();
  for (const row of rows) {
    try {
      groups.set(row.k, [...(groups.get(row.k) || []), row.read()]);
    } catch {}
  }
  return groups;
}`,
    'group-bucket',
    [
      () => [
        [
          { k: 'a', read: fail },
          { k: 'b', read: read(1) },
          { k: 'b', read: fail },
          { k: 'b', read: read(2) },
        ],
      ],
    ],
  );
  check(
    `function select(rows: string[]) {
  const groups: Record<string, string[]> = Object.create(null)
  rows.forEach(row => {
    groups[row] = groups[row] ? [...groups[row], row] : [row]
  })
  return groups
}`,
    'group-bucket',
    [() => [['a', '__proto__', 'a', 'constructor']], () => [[]]],
  );
});

test('grows reassigned local collections in place', () => {
  check(
    `function select(rows: number[]) {
  let out: number[] = [];
  for (const row of rows) if (!out.includes(row)) out = [...out, row];
  return out;
}`,
    'loop-append',
    [() => [[]], () => [[1, NaN, 1, NaN, -0, 0]], () => [[, 2]]],
  );
  // Errors during iteration must not expose partial results.
  check(
    `function select(rows: any[]) {
  let out: any[] = [];
  for (const row of rows) {
    try {
      out = [...out, row.id, ...row.tags];
    } catch {}
  }
  return out;
}`,
    'loop-append',
    [() => [[{ id: 1, tags: [2, , 3] }, { id: 4 }, { id: 5, tags: [] }]]],
  );
  check(
    `function select(rows: string[]) {
  let byId: Record<string, string> = {}
  for (const row of rows) byId = { ...byId, [row]: row }
  return byId
}`,
    'loop-assign',
    [() => [['b', '__proto__', '1', 'b']]],
  );
});

test('leaves escaping, aliased or shared accumulators unchanged', () => {
  for (const args of [
    '(a, x) => { log(a); return [...a, x] }, []',
    '(a, x) => { if (x.reset) return x.list; return [...a, x] }, []',
    '(a, x) => x.reset ? x.list : [...a, x], []',
    '(a, x) => [...a, x], seed',
    '(a, x) => [...a, x], [...seed]',
    '(a, x) => a.concat(x), []',
    '(a, x) => [x, ...a], []',
    '(a, x, i, all) => [...a, x], []',
    'async (a, x) => [...a, x], []',
    '(a, x) => [...a, () => a.length], []',
    '(a, x) => [...a, a], []',
    '(a, x) => ({ [x.id]: x, ...a }), {}',
    '(a, x) => ({ ...a, [x.id]: x, n: 1 }), {}',
    '(a, x) => ({ ...a, __proto__: x }), {}',
    '(a, x) => ({ ...a, [x.id]: () => x }), {}',
    '(a, x) => ({ ...a, [x.id]: a }), {}',
    '(a, x) => ({ ...a, ...x }), {}',
    '(a, x) => ({ ...a, [x.id]: x }), Object.create(null)',
    '(a, x) => { const old = a[x.id]; a[x.id] = [...(a[x.id] || []), x]; save(old); return a }, {}',
    '(a, x) => { a[next()] = [...(a[next()] || []), x]; return a }, {}',
    '(a, x) => { a[x.id] = (a[x.id] || []).concat(x); return a }, {}',
  ]) {
    const source = 'const select = (rows) => rows.reduce(' + args + ')';
    assert.equal(rewrite(source, 'src/a.js'), undefined, source);
  }
  for (const body of [
    'let out=[]; for(const x of rows){ history.push(out); out=[...out,x] } return out',
    'let out=[]; const first=out; for(const x of rows) out=[...out,x]; return [first,out]',
    'let out=[]; rows.forEach(x=>{ out=[...out,x] }); return out',
    'let out=[]; for(const x of rows){ out=[...out,x]; peek() } function peek(){ seen.push(out) } return out',
    'let out=[]; out=[...out,rows]; return out',
    'let out: readonly number[]=[]; for(const x of rows) out=[...out,x]; return out',
    'const g={}; register(g); for(const x of rows) g[x]=[...(g[x]||[]),x]; return g',
    'const g={}; for(const x of rows){ g[x]=[...(g[x]||[]),x]; keep(g[x]) } return g',
  ]) {
    assert.equal(rewrite('function select(rows){' + body + '}'), undefined, body);
  }
});

test('selects the sorted head in one pass with identical identity and fallbacks', () => {
  const one = { score: 1 },
    other = { score: 1 },
    two = { score: 2 };
  class List extends Array {}
  const iterated = [two, two];
  iterated[Symbol.iterator] = function* () {
    yield one;
    yield two;
  };
  const inputs = [
    [],
    [null],
    [two],
    [
      {
        get score() {
          throw new Error('unused');
        },
      },
    ],
    [two, one, other],
    [two, other, one],
    [{ score: 0 }, { score: -0 }],
    [{ score: NaN }, two, one],
    [{ score: Infinity }, { score: Infinity }, two],
    [{ score: '10' }, { score: '2' }],
    [undefined, two, one],
    [, two, , one],
    [null, one],
    new List(two, one),
    iterated,
    ...Array.from({ length: 40 }, (_, i) =>
      Array.from({ length: i }, (_, n) => ({ score: (n * 17 + i) % 11 })),
    ),
  ];
  for (const expression of [
    '[...items].sort((a, b) => a.score - b.score)[0]',
    'items.slice().sort((a, b) => b.score - a.score)[0]',
    'items.toSorted((a, b) => { return a.score - b.score }).at(0)',
  ]) {
    const source = 'function select(items: any[]) {\r\n  return ' + expression + ';\r\n}';
    const patch = rewrite(source);
    assert.equal(patch?.rule.id, 'first-by-sort', source);
    assert.ok(!patch.source.replaceAll('\r\n', '').includes('\n'));
    const before = load(source),
      after = load(patch.source);
    inputs.forEach((items, i) => {
      const copy = Array.prototype.slice.call(items);
      const expected = run(before, [items]),
        actual = run(after, [items]);
      assert.equal(actual.error, expected.error, 'input ' + i);
      assert.ok(Object.is(actual.value, expected.value), 'input ' + i);
      assert.deepEqual(Array.prototype.slice.call(items), copy);
    });
  }
  check('const select = (items: number[]) => [...items].sort((a, b) => b - a)[0]', 'first-by-sort', [
    () => [[3, 9, -1]],
    () => [[1, NaN, 5]],
    () => [['4', 30]],
    () => [new Set([2, 8])],
  ]);
});

test('does not replace observable sorts or comparators it cannot prove', () => {
  for (const body of [
    'return items.sort((a,b)=>a.score-b.score)[0]',
    'return [...items].sort((a,b)=>a.name.localeCompare(b.name))[0]',
    'return [...items].sort((a,b)=>a.score-b.rank)[0]',
    'return [...items].sort(compare)[0]',
    'return [...items].sort((a,b)=>a.score-b.score)[1]',
    'return [...items].sort((a,b)=>a.score-b.score)[0]()',
    'items.toSorted((a,b)=>a-b)[0].seen = true; return items',
    'return [...load()].sort((a,b)=>a-b)[0]',
    'const Number = custom; return [...items].sort((a,b)=>a-b)[0]',
  ]) {
    assert.equal(rewrite('function select(items){' + body + '}'), undefined, body);
  }
});

test('sorting observes getters exactly once per original read, including a failed fast path', () => {
  const text = 'function select(items){ return [...items].sort((a,b)=>a.data.score-b.data.score)[0] }';
  const patch = rewrite(text, 'src/rank.js');
  assert.equal(patch?.rule.id, 'first-by-sort');
  const observe = (fn, mode) => {
    const seen = [];
    const values = [7, 2, 4, 1, 6].map((score, id) => ({ id, data: { score } }));
    const at = values[1];
    if (mode === 'field')
      Object.defineProperty(at.data, 'score', {
        get() {
          seen.push('rank');
          return seen.length;
        },
      });
    if (mode === 'index')
      Object.defineProperty(values, 1, {
        get() {
          seen.push('index');
          return at;
        },
      });
    if (mode === 'inherited') {
      delete at.data.score;
      Object.setPrototypeOf(at.data, {
        get score() {
          seen.push('inherited');
          return 2;
        },
      });
    }
    return { winner: fn(values).id, seen };
  };
  for (const mode of ['field', 'index', 'inherited'])
    assert.deepEqual(observe(load(patch.source), mode), observe(load(text), mode));
});

test('grouping never mutates inherited storage and keeps the original key reads', () => {
  const inherited = [];
  const id = '__faInheritedSlot__';
  Object.defineProperty(Object.prototype, id, { value: inherited, configurable: true, writable: true });
  try {
    for (const text of [
      'function select(rows){const out={};for(const row of rows)out[row.key]=[...(out[row.key] || []),row.v];return out}',
      'function select(rows){return rows.reduce((acc,row)=>({...acc,[row.key]:[...(acc[row.key] || []),row.v]}),{})}',
      'function select(rows){const out=new Map();for(const row of rows)out.set(row.key,[...(out.get(row.key) || []),row.v]);return out}',
    ]) {
      const patch = rewrite(text, 'src/group.js');
      assert.equal(patch?.rule.id, 'group-bucket', text);
      const observe = (fn) => {
        let reads = 0;
        const rows = [
          { key: id, v: 1 },
          { key: id, v: 2 },
          {
            get key() {
              return ++reads % 2 ? id : 'b';
            },
            v: 3,
          },
        ];
        const out = fn(rows);
        return { out, reads };
      };
      assert.deepEqual(observe(load(patch.source)), observe(load(text)));
      assert.deepEqual(inherited, []);
    }
  } finally {
    delete Object.prototype[id];
  }
});

test('custom arrays keep callback arity and cannot impersonate native reducers', () => {
  const text = 'function select(rows){return rows.reduce((acc,row)=>[...acc,row],[])}';
  const custom = () => {
    const rows = [1, 2];
    rows.reduce = function (callback, seed) {
      const first = callback(seed, 1, 0, []);
      const second = callback(first, 2, 1, []);
      return [callback.length, seed, first, second];
    };
    return [rows];
  };
  check(text, 'reduce-append', [custom]);
});

test('keeps object key coercion before value evaluation', () => {
  const text = 'function select(rows){return rows.reduce((acc,row)=>({...acc,[row.key]:row.value}),{})}';
  const make = () => {
    const order = [];
    return [
      [
        {
          key: {
            [Symbol.toPrimitive]() {
              order.push(1);
              return 'x';
            },
          },
          get value() {
            return order.length;
          },
        },
      ],
    ];
  };
  check(text, 'reduce-assign', [make]);
});

test('rejects shadowed returns, escaping references and writes to const', () => {
  for (const body of [
    'return rows.reduce((a,x)=>{if(x.skip){const a=x.data;return a}return [...a,x]},[])',
    'return rows.reduce((a,x)=>{save(a.valueOf?.());return [...a,x]},[])',
    'const a=[];for(const x of rows)a=[...a,x];return a',
    'const a=[];for(const x of rows){const a=[];a=[...a,x]}return a',
    'return rows.reduce((a,x)=>{const prev = (a.valueOf as any)(); keep(prev); return [...a,x]},[])',
  ])
    assert.equal(rewrite('function select(rows){' + body + '}'), undefined, body);
});
