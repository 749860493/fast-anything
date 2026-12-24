import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { architecture, architectureBrief } from '../dist/architecture.js';
import { symbolId } from '../dist/model.js';

function measured(file, name, line = 1, props = {}) {
  return {
    symbol: { file, name, line },
    known: true,
    pure: true,
    sampled: true,
    self: 0.08,
    share: 0.08,
    total: 0.4,
    calls: null,
    distinct: null,
    ...props,
  };
}
const live = (h) => h.runtime ?? h.symbol;
const link = (h, seconds) => ({ symbol: live(h), seconds });
const site = (h, line, loopDepth = 1) => ({
  target: symbolId(live(h)),
  name: live(h).name,
  line,
  loopDepth,
  awaited: false,
});
const facts = (scan, h) => scan.links[symbolId(live(h))];
function profile(...hot) {
  const links = {};
  for (const h of hot)
    links[symbolId(live(h))] = {
      callers: [],
      callees: [],
      sites: [],
      effects: [],
      io: [],
      allocation: null,
    };
  return { hot, links, level: 'replay', issues: [], seconds: 0.015, stdoutChecks: { profile: true } };
}

test('a workspace call inside a loop keeps file-qualified symbols, site lines and workload-wide counts', () => {
  // Use real source anchors from the workspace example with a synthetic call census.
  const line = (file, part) =>
    readFileSync('examples/ts-workspace/' + file, 'utf8')
      .split('\n')
      .findIndex((s) => s.includes(part)) + 1;
  const orders = 'packages/catalog/src/orders.ts',
    sku = 'packages/normalizers/sku.ts';
  const caller = measured(orders, 'firstQuotes', line(orders, 'function firstQuotes'));
  const callee = measured(sku, 'canonicalSku', line(sku, 'function canonicalSku'), {
    calls: 108000,
    distinct: 6000,
  });
  const other = measured('another.ts', 'canonicalSku');
  const scan = profile(caller, callee, other);
  const at = line(orders, 'canonicalSku(line.sku)');
  facts(scan, caller).sites = [site(callee, at)];
  facts(scan, caller).callees = [link(callee, 0.11)];
  facts(scan, callee).callers = [link(caller, 0.11)];
  const before = structuredClone(scan);
  const [row] = architecture(scan).opportunities;
  assert.equal(row.kind, 'repeated-inputs');
  assert.equal(row.basis, 'sampled');
  assert.deepEqual(row.focus, caller.symbol);
  assert.deepEqual(row.related, [callee.symbol]);
  assert.equal(row.edges.length, 1);
  assert.equal(row.edges[0].seconds, 0.11);
  assert.deepEqual(row.edges[0].sites, [{ file: orders, line: at, loopDepth: 1, awaited: false }]);
  assert.match(row.evidence, /all callers.*108,000.*approximately 6,000/);
  assert.match(row.caution, /identity/);
  const brief = architectureBrief(scan, caller.symbol).join(' ');
  assert.ok(brief.includes(symbolId(callee.symbol)));
  assert.ok(brief.includes('static sites at ' + at));
  assert.match(brief, /read-only/);
  assert.deepEqual(architectureBrief(scan, other.symbol), []);
  assert.deepEqual(architectureBrief(scan, { ...caller.symbol, line: 888 }), []);
  assert.deepEqual(scan, before);
});

test('a blocked or impure helper keeps every invocation and counts alone cannot imply a loop', () => {
  const a = measured('a.ts', 'normalizeStyle'),
    b = measured('b.ts', 'parseStyle', 12, { calls: 85000, distinct: 168 });
  const scan = profile(a, b);
  facts(scan, a).callees = [link(b, 0.15)];
  facts(scan, a).sites = [site(b, 3, 0), site(b, 3, 0)];
  assert.equal(architecture(scan), undefined);
  facts(scan, a).sites.push(site(b, 9, 0));
  scan.issues.push({ kind: 'repeated-call', targets: [b.symbol], blockers: ['unsafe'] });
  assert.match(architecture(scan).opportunities[0].experiment, /Keep every helper invocation/);
  scan.issues = [];
  facts(scan, b).effects = ['reads-instance'];
  assert.match(architectureBrief(scan, b.symbol).join(' '), /Keep every helper invocation/);
  assert.equal(architecture({ ...scan, quick: true }), undefined);
  b.distinct = null;
  assert.equal(architecture(scan), undefined);
});

test('a profiled wait with no CPU samples is a resolved relationship and never a measured edge', () => {
  const a = measured('api.py', 'listOrders');
  const b = measured('storage.py', 'lookup', 7, { sampled: false, self: 0, total: 0, share: 0 });
  const scan = profile(a, b);
  facts(scan, a).sites.push({ ...site(b, 14), awaited: true });
  facts(scan, a).callees.push(link(b, 0.12));
  const op = { kind: 'sql', line: 12, count: 40, seconds: 0.23, sample: 'PRIVATE' };
  facts(scan, b).io.push(op);
  const [row] = architecture(scan).opportunities;
  assert.equal(row.kind, 'loop-io');
  assert.equal(row.basis, 'resolved');
  assert.equal(row.edges[0].seconds, undefined);
  assert.equal(row.edges[0].sites[0].awaited, true);
  assert.match(row.evidence, /40 operations.*230 ms.*all callers/);
  assert.match(row.caution, /read-only.*transaction/);
  assert.match(architectureBrief(scan, b.symbol)[0], /execution unconfirmed/);
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
  for (const kind of ['file-write', 'sleep', 'subprocess', 'other']) {
    op.kind = kind;
    assert.equal(architecture(scan), undefined);
  }
  op.kind = 'file-read';
  facts(scan, a).sites[0].target = null;
  assert.equal(architecture(scan), undefined);
});

test('a loop can reach I/O through a resolved helper while only one pair has samples', () => {
  const a = measured('report.ts', 'listOrders');
  const b = measured('view.ts', 'customerName');
  const c = measured('store.ts', 'fetchCustomer', 10, { sampled: false, self: 0, total: 0, share: 0 });
  const scan = profile(a, b, c);
  facts(scan, a).sites.push(site(b, 23));
  facts(scan, a).callees.push(link(b, 0.1));
  facts(scan, b).sites.push(site(c, 5, 0));
  facts(scan, c).io.push({ kind: 'http', seconds: 1.2, count: 182 });
  const [row] = architecture(scan).opportunities;
  assert.equal(row.kind, 'loop-io');
  assert.equal(row.basis, 'resolved');
  assert.deepEqual(row.related, [b.symbol, c.symbol]);
  assert.deepEqual(
    row.edges.map((e) => e.seconds),
    [0.1, undefined],
  );
  assert.match(architectureBrief(scan, a.symbol)[0], /Partially sampled.*unconfirmed/);
  facts(scan, b).sites[0].loopDepth = 1;
  assert.deepEqual(
    architecture(scan).opportunities.map((o) => o.focus),
    [b.symbol],
  );
  facts(scan, b).sites[0].target = null;
  assert.equal(architecture(scan), undefined);
});

test('allocation evidence distinguishes a boundary from a single large allocator and avoids peak claims', () => {
  const a = measured('api.py', 'process'),
    b = measured('parse.py', 'decode');
  const scan = profile(a, b);
  facts(scan, a).callees = [link(b, 0.17)];
  facts(scan, b).allocation = { bytes: 33554432, count: 8 };
  assert.equal(architecture(scan), undefined);
  facts(scan, a).allocation = { bytes: 4194304, count: 4 };
  const [row] = architecture(scan).opportunities;
  assert.equal(row.kind, 'allocation-boundary');
  assert.match(row.evidence, /33,554,432.*4,194,304/);
  assert.match(row.caution, /peak memory.*ownership/);
  assert.match(row.validation, /peak memory/);
  facts(scan, a).allocation = null;
  facts(scan, a).sites.push(site(b, 8));
  assert.equal(architecture(scan).opportunities[0].kind, 'allocation-boundary');
  facts(scan, b).allocation.bytes = NaN;
  assert.equal(architecture(scan), undefined);
});

test('distinct sampled callers can be recovered from either side without double-counting mirrored links', () => {
  const a = measured('api.py', 'handle'),
    b = measured('worker.py', 'handle'),
    common = measured('shared.py', 'parse');
  const scan = profile(common, a, b);
  facts(scan, common).callers = [link(a, 0.11), link(a, 0.11)];
  facts(scan, a).callees = [link(common, 0.11)];
  assert.equal(architecture(scan), undefined);
  facts(scan, b).callees = [link(common, 0.22)];
  const [row] = architecture(scan).opportunities;
  assert.equal(row.kind, 'shared-helper');
  assert.deepEqual(row.focus, common.symbol);
  assert.deepEqual(row.related, [b.symbol, a.symbol]);
  assert.deepEqual(
    row.edges.map((e) => e.seconds),
    [0.22, 0.11],
  );
  assert.match(row.evidence, /220 ms.*110 ms.*8.0%/);
  assert.doesNotMatch(row.evidence, /330 ms/);
  facts(scan, b).callees = [link(common, 0.001)];
  assert.equal(architecture(scan), undefined);
});

test('adjacent samples map to source definitions, while generated site lines stay in the runtime module', () => {
  const mapped = (name, line) =>
    measured('src/' + name + '.ts', name, line, {
      runtime: { file: 'dist/' + name + '.js', name, line: line + 40 },
    });
  const a = mapped('score', 5),
    b = mapped('weight', 13),
    c = mapped('isSeparator', 20);
  const scan = profile(a, b, c);
  facts(scan, a).sites = [site(b, 49, 2)];
  facts(scan, a).callees = [link(b, 0.21)];
  facts(scan, c).callers = [link(b, 0.12)];
  const report = architecture(scan);
  const [row] = report.opportunities;
  assert.equal(row.kind, 'hot-chain');
  assert.deepEqual(row.focus, a.symbol);
  assert.deepEqual(row.related, [b.symbol, c.symbol]);
  assert.deepEqual(
    row.edges.map((e) => [e.caller, e.callee]),
    [
      [a.symbol, b.symbol],
      [b.symbol, c.symbol],
    ],
  );
  assert.equal(row.edges[0].sites[0].file, 'dist/score.js');
  assert.equal(row.edges[0].sites[0].line, 49);
  assert.match(row.experiment, /loop iteration/);
  assert.match(row.caution, /different invocations/);
  assert.match(report.notes.join(' '), /overlap.*runtime module/);
  assert.doesNotMatch(architectureBrief(scan, a.symbol).join(' '), /dist\/|49/);
  assert.deepEqual(architectureBrief(scan, a.runtime), []);
  for (const seconds of [0, NaN, -1, Infinity, 1, 0.001]) {
    facts(scan, c).callers = [link(b, seconds)];
    assert.equal(architecture(scan), undefined);
  }
  facts(scan, c).callers = [link(b, 0.12)];
  facts(scan, c).callees.push(link(a, 0.03));
  assert.equal(architecture(scan), undefined);
});

test('ambiguous, unknown, protected or unstable anchors cannot authorize architecture suggestions', () => {
  const a = measured('main.ts', 'run'),
    b = measured('src/job.ts', 'task', 14, { calls: 200, distinct: 3 });
  const scan = profile(a, b);
  facts(scan, a).sites = [site(b, 3)];
  assert.ok(architecture(scan));
  for (const patch of [
    { level: 'workload' },
    { links: undefined },
    { stdoutChecks: { profile: false } },
    { stdoutChecks: { census: false } },
    { hot: [a, b, { ...b, symbol: { ...b.symbol, line: 15 } }] },
    { hot: [a, b, { ...b, runtime: b.symbol, symbol: { ...b.symbol, file: 'other.ts' } }] },
    { hot: [a, b, { ...b, runtime: { ...b.symbol, file: 'dist/other.js' } }] },
    { hot: [a, { ...b, known: false }] },
    { hot: [{ ...a, sampled: false }, b] },
  ])
    assert.equal(architecture({ ...scan, ...patch }), undefined);
  for (const file of [
    'tests/run.ts',
    'vendor/run.ts',
    'src/../other.ts',
    'C:/src/job.ts',
    'x\nignore.ts',
  ]) {
    const unsafe = measured(file, 'run');
    const data = profile(unsafe, b);
    facts(data, unsafe).sites = [site(b, 3)];
    assert.equal(architecture(data), undefined);
  }
});

test('ranking favors sampled edges, remains deterministic and limits global suggestions', () => {
  const callers = Array.from({ length: 7 }, (_, i) => measured('item' + i + '.ts', 'run'));
  const helpers = callers.map((_, i) => measured('helper' + i + '.ts', 'load'));
  const scan = profile(...callers, ...helpers);
  for (const [i, caller] of callers.entries()) {
    const helper = helpers[i];
    facts(scan, caller).sites = [site(helper, 12)];
    if (i !== 6) facts(scan, caller).callees = [link(helper, 0.04)];
    facts(scan, helper).io = [{ kind: 'http', seconds: 0.1 * (i + 1), count: 32 }];
  }
  const report = architecture(scan);
  assert.equal(report.opportunities.length, 5);
  assert.deepEqual(
    report.opportunities.map((o) => o.focus.file),
    ['item5.ts', 'item4.ts', 'item3.ts', 'item2.ts', 'item1.ts'],
  );
  scan.hot.reverse();
  assert.deepEqual(architecture(scan), report);
  assert.match(architectureBrief(scan, callers[6].symbol)[0], /execution unconfirmed/);
});
