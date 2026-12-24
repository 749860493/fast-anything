import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { swift } from '../dist/calls/swift.js';

const example = fileURLToPath(new URL('../examples/swift', import.meta.url));
const source = readFileSync(join(example, 'main.swift'), 'utf8');

const discover = (text) => swift.discover(text, 'main.swift');
const find = (text, name) => discover(text).find((b) => b.name === name);
const probe = (text, name, mode) => swift.instrument(text, 'main.swift', find(text, name), mode);

const program = String.raw`func sortInPlace(_ values: inout [Int]) {
    values.sort()
}

func label(_ word: String, repeated count: Int) -> [String] { Array(repeating: word, count: count) }

func position(of needle: Int, in values: [Int]) -> Int? {
    var copy = values
    copy.sort() // mutates a local copy only
    return copy.firstIndex(of: needle)
}

func scale(_ value: Int, by factor: Int) -> Int { value * factor }

func weigh(_ rows: [[UInt8]], _ weights: [Double], negate: Bool = false) -> Double {
    var total = 0.0
    for (row, weight) in zip(rows, weights) {
        for x in row { total += Double(x) * weight }
    }
    return negate ? -total : total
}

func depth(_ n: Int) -> Int {
    if n == 0 { return 0 }
    return depth(n - 1) + 1 // recursion goes back through the probe
}

var data = [3, 1, 2]
sortInPlace(&data)
print(data)
print(label("a\"\n", repeated: 2).count)
print(position(of: 3, in: [3, 1, 2]) ?? -1)
print(scale(1 << 52, by: 4))
print(scale(1 << 60, by: 1))
print(weigh([[1, 2], [3]], [0.5, 2]))
print(depth(40))
`;

const MODELS = String.raw`enum Level: String {
    case low, high
}

struct Point {
    var x: Double
    let y: Int
}

struct Order {
    let id: Int
    var customer: String
    var items: [Int] = []
    var level = Level.low
    var at: Point?
}

struct Report {
    var count = 0
    var byCustomer: [String: [Int]] = [:]
    var last: Order?
    let version = 2
}

final class Shop {
    private let orders: [Order]
    private var calls = 0
    var name = "shop"

    init(orders: [Order]) {
        self.orders = orders
    }

    func audit(_ wanted: Level, skip: Set<String>) -> Report {
        calls += 1
        var report = Report()
        for order in orders where order.level == wanted && !skip.contains(order.customer) {
            report.count += 1
            report.byCustomer[order.customer, default: []].append(order.id)
            report.last = order
        }
        return report
    }

    static func make(_ size: Int) -> Shop {
        Shop(orders: (0..<size).map { Order(id: $0, customer: "c\($0)") })
    }
}

struct Counter {
    var total = 0
    private(set) var steps: [Int] = []

    mutating func bump(by step: Int) {
        total += step
        steps.append(step)
    }
}

func tally(_ prices: [String: Double], _ points: [Point]) -> [String: Int] {
    var out: [String: Int] = [:]
    for (name, price) in prices { out[name] = Int(price * 2) + points.count }
    return out
}

let orders = [
    Order(id: 1, customer: "ada", items: [1, 2], level: .high, at: Point(x: 1.5, y: 2)),
    Order(id: 2, customer: "bob"),
    Order(id: 3, customer: "ada \"q\" é", items: [7], level: .high),
]
let shop = Shop(orders: orders)
let first = shop.audit(.high, skip: ["nobody"])
let second = shop.audit(.high, skip: ["ada", "zed"])
var counter = Counter()
counter.bump(by: 2)
counter.bump(by: 5)
let made = Shop.make(2).audit(.low, skip: [])
print(first.count, second.count, counter.total, made.count, tally(["a": 1.5], [Point(x: 2, y: 3), Point(x: 0, y: 1)])["a"] ?? 0)
`;

const output = ['[1, 2, 3]', '2', '2', '18014398509481984', '1152921504606846976', '7.5', '40'];
const lines = (count) =>
  output
    .slice(0, count)
    .map((line) => line + '\n')
    .join('');

test('discovers the example function', () => {
  assert.deepEqual(discover(source), [
    {
      name: 'uniqueCount',
      line: 1,
      parameters: ['ints'],
      signature: 'funcuniqueCount(_ids:[Int])->Int',
    },
  ]);
});

test('maps parameter types, labels, defaults, inout and harmless attributes', () => {
  const text = `import Foundation

@discardableResult
public func mix(_ a: Int32, b: UInt8, label c: Double = 1.5, _ d: Bool, e: String = ",){") -> Int { 0 }
@inline(__always) func many(_ a: Array<Int>, _ b: [UInt], _ c: [String], _ d: [Double], _ e: [[Int]]) -> [Int]? { nil }
private func reorder(
    _ values: inout [Int], // in place
    descending: Bool = false,
) {}
`;
  assert.deepEqual(
    discover(text).map((b) => [b.name, b.line, b.parameters]),
    [
      ['mix', 4, ['int', 'uint', 'float', 'bool', 'string']],
      ['many', 5, ['ints', 'uints', 'strings', 'json', 'json']],
      ['reorder', 6, ['ints', 'bool']],
    ],
  );
  assert.deepEqual(
    discover(program).map((b) => b.name),
    ['sortInPlace', 'label', 'position', 'scale', 'weigh', 'depth'],
  );
});

test('ignores unsupported or doubtful declarations', () => {
  const rejected = [
    'struct S { func f(_ x: Int) -> Int { x } }',
    'extension Int { func f(_ x: Int) -> Int { x } }',
    'func outer() { func f(_ x: Int) -> Int { x } }',
    'func f() -> Int { 1 }',
    'func f(_ x: Int) { print(x) }',
    'func f(_ x: Int) async -> Int { x }',
    'func f(_ x: Int) throws -> Int { x }',
    'func f<T>(_ x: [T]) -> Int { x.count }',
    'func f(_ x: Int...) -> Int { x.count }',
    'func f(_ x: (Int) -> Int) -> Int { x(1) }',
    'func f(_ x: Int?) -> Int { x ?? 0 }',
    'func f(_ x: Int) -> (Int, Int) { (x, x) }',
    'func f(_ _: Int) -> Int { 1 }',
    '@inlinable public func f(_ x: Int) -> Int { x }',
    'prefix func f(_ x: Int) -> Int { x }',
    'func f(_ x: Int) -> String { #function }',
    '#if DEBUG\nfunc f(_ x: Int) -> Int { x }\n#endif',
    '// func f(_ x: Int) -> Int { x }',
    '/* /* nested */ func f(_ x: Int) -> Int { x } */',
    'let s = "func f(_ x: Int) -> Int { x }"',
    'let s = """\nfunc f(_ x: Int) -> Int { x }\n"""',
    'let s = #"a \\#("}") func f(_ x: Int) -> Int { x }"#',
    'func f(_ x: Int) -> Int {',
  ];
  for (const text of rejected) assert.deepEqual(discover(text), [], text);
  // Types of the file that cannot be built again hold no probe, and neither does what uses them.
  for (const body of [
    'lazy var cache: [Int] = []',
    'weak var parent: S?',
    'var sink: (Int) -> Void',
    'let handle: FileHandle',
    'var x: Int\n    init(seed: Int) { x = seed * 2 }',
    'var x: Int { didSet { print(x) } }',
    'var x = 1, y = 2',
  ]) {
    const text = `final class S {\n    ${body}\n    func f(_ n: Int) -> Int {\n        n\n    }\n}\nfunc g(_ s: S) -> Int { 1 }`;
    assert.deepEqual(discover(text), [], body);
  }
  for (const head of ['class S<T>', 'class S: Base', 'actor S', 'protocol S', 'extension S']) {
    const text = `class Base {}\n${head} {\n    func f(_ n: Int) -> Int {\n        n\n    }\n}`;
    assert.deepEqual(discover(text), [], head);
  }
  const twice =
    'struct S {\n    func f(_ n: Int) -> Int {\n        n\n    }\n    func f(_ n: Double) -> Int {\n        1\n    }\n}';
  assert.deepEqual(discover(twice), []);
  assert.deepEqual(swift.discover(source, 'pkg/Package.swift'), []);
  assert.deepEqual(swift.discover(source, 'main.ts'), []);
});

test('finds methods and functions over the types of the file', () => {
  const found = discover(MODELS).map((b) => [b.name, b.parameters.join(), b.signature]);
  assert.deepEqual(found, [
    ['audit', 'json,json,json', 'Shop.funcaudit(_wanted:Level,skip:Set<String>)->Report'],
    ['make', 'int', 'Shop.staticfuncmake(_size:Int)->Shop'],
    ['bump', 'json,int', 'Counter.mutatingfuncbump(bystep:Int)'],
    ['tally', 'json,json', 'functally(_prices:[String:Double],_points:[Point])->[String:Int]'],
  ]);
});

test('is not confused by braces in literals', () => {
  const text = String.raw`let a = "}\(["{"].joined())"
let b = #"{"#
let c = /\{[a-z]+/
let d = [1, 2].reduce(8, /) / 2
func real(_ x: Int) -> Int { x }
`;
  assert.deepEqual(
    discover(text).map((b) => [b.name, b.line]),
    [['real', 5]],
  );
});

test('keeps signatures stable across formatting and body changes only', () => {
  const short = find('func f(_ x: [Int]) -> Int { x.count }', 'f');
  const long = find('func f(\n  _ x : [Int] // ids\n) -> Int\n{\n  return x.count + 0\n}', 'f');
  const retyped = find('func f(_ x: [Int32]) -> Int { x.count }', 'f');
  assert.equal(short.signature, long.signature);
  assert.notEqual(short.signature, retyped.signature);
  const changed = 'func f(_ x: [Int32]) -> Int { x.count }';
  assert.equal(swift.instrument(changed, 'main.swift', short, 'record'), undefined);
});

test('injects a probe while preserving top-level code and newlines', () => {
  const target = find(source, 'uniqueCount');
  for (const mode of ['record', 'replay']) {
    const probed = probe(source, 'uniqueCount', mode);
    assert.ok(probed.startsWith(source.slice(0, source.indexOf('{') + 1)));
    assert.ok(probed.includes(source.slice(source.indexOf('let ids'))));
    assert.match(probed, /import Foundation/);
    assert.deepEqual(discover(probed), []);
    assert.equal(swift.instrument(probed, 'main.swift', target, mode), undefined);
    const crlf = source.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n');
    assert.doesNotMatch(probe(crlf, 'uniqueCount', mode), /(?<!\r)\n/);
  }
});

const available = (command) => {
  const ran = spawnSync(command, ['--version'], { encoding: 'utf8' });
  return ran.status === 0 && Number(/Swift version (\d+)/.exec(ran.stdout + ran.stderr)?.[1]) >= 6;
};
const hasCompiler = available('swiftc');
const hasPackageManager = available('swift');
const limits = { encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 };

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fa-swift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

function execute(io, cwd, command, args, input = '') {
  const result = join(io, 'output.jsonl');
  const cases = join(io, 'input.jsonl');
  rmSync(result, { force: true });
  writeFileSync(cases, input);
  const env = { ...process.env, FAST_ANYTHING_OUTPUT: result, FAST_ANYTHING_INPUT: cases };
  const ran = spawnSync(command, args, { ...limits, cwd, env });
  const written = existsSync(result) ? readFileSync(result, 'utf8') : '';
  return {
    status: ran.status,
    stdout: ran.stdout?.replaceAll('\r\n', '\n'),
    stderr: ran.stderr,
    records: written
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

function compile(t, text) {
  const dir = temporary(t);
  writeFileSync(join(dir, 'main.swift'), text);
  const binary = join(dir, process.platform === 'win32' ? 'app.exe' : 'app');
  const flags = ['-swift-version', '6', '-warnings-as-errors', 'main.swift', '-o', binary];
  const built = spawnSync('swiftc', flags, { ...limits, cwd: dir });
  assert.equal(built.status, 0, built.stderr);
  return (input) => execute(dir, dir, binary, [], input);
}

test('records real calls without changing the workload', { skip: !hasCompiler, timeout: 900_000 }, (t) => {
  const record = (name) => {
    const ran = compile(t, probe(program, name, 'record'))();
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, lines(output.length));
    assert.ok(ran.records.every((r) => Number.isInteger(r.ns) && r.ns >= 0));
    return ran.records.map(({ args, value, after }) => ({ args, value, after }));
  };
  assert.deepEqual(record('sortInPlace'), [{ args: [[3, 1, 2]], value: null, after: [[1, 2, 3]] }]);
  assert.deepEqual(record('label'), [{ args: ['a"\n', 2], value: ['a"\n', 'a"\n'], after: ['a"\n', 2] }]);
  assert.deepEqual(record('position'), [{ args: [3, [3, 1, 2]], value: 2, after: [3, [3, 1, 2]] }]);
  // Wide results become strings; a call with a wide argument is skipped.
  assert.deepEqual(record('scale'), [
    { args: [2 ** 52, 4], value: '18014398509481984', after: [2 ** 52, 4] },
  ]);
  const weighed = [[[1, 2], [3]], [0.5, 2], false];
  assert.deepEqual(record('weigh'), [{ args: weighed, value: 7.5, after: weighed }]);
  const recursive = record('depth');
  assert.equal(recursive.length, 16);
  assert.ok(recursive.every((r) => r.value === r.args[0]));
});

test(
  'replays typed cases and stops before the rest of the workload',
  { skip: !hasCompiler, timeout: 900_000 },
  (t) => {
    const replay = (name, input, records, reached) => {
      const run = compile(t, probe(program, name, 'replay'));
      const ran = run(input);
      assert.equal(ran.status, 0, ran.stderr);
      assert.equal(ran.stdout, lines(reached));
      assert.deepEqual(ran.records, records);
      return run;
    };
    const sort = replay(
      'sortInPlace',
      '[[5,4]]\n[[]]\n',
      [
        { value: null, after: [[4, 5]] },
        { value: null, after: [[]] },
      ],
      0,
    );
    for (const invalid of ['[["x"]]\n', '[[1],2]\n', 'process.exit()\n']) {
      const failed = sort(invalid);
      assert.notEqual(failed.status, 0, invalid);
      assert.deepEqual(failed.records, []);
    }
    replay('label', '["é",3]\n', [{ value: ['é', 'é', 'é'], after: ['é', 3] }], 1);
    replay(
      'position',
      '[9,[9,1]]\n[7,[1]]\n',
      [
        { value: 1, after: [9, [9, 1]] },
        { value: null, after: [7, [1]] },
      ],
      2,
    );
    replay('weigh', '[[[4]],[0.25],true]\n', [{ value: -1, after: [[[4]], [0.25], true] }], 5);
    replay('depth', '[3]\n', [{ value: 3, after: [3] }], 6);
  },
);

test(
  'records and replays the SwiftPM example with its normal build',
  { skip: !hasPackageManager, timeout: 900_000 },
  (t) => {
    const root = temporary(t);
    const io = temporary(t);
    cpSync(example, root, { recursive: true, filter: (path) => basename(path) !== '.build' });
    const run = (mode, input) => {
      writeFileSync(join(root, 'main.swift'), probe(source, 'uniqueCount', mode));
      const flags = ['build', '-c', 'release', '-Xswiftc', '-warnings-as-errors'];
      const built = spawnSync('swift', flags, { ...limits, cwd: root });
      assert.equal(built.status, 0, built.stdout + built.stderr);
      const invocation = ['run', '--skip-build', '-c', 'release', 'Catalog'];
      const ran = execute(io, root, 'swift', invocation, input);
      assert.equal(ran.status, 0, ran.stderr);
      return ran;
    };
    const recorded = run('record');
    assert.equal(recorded.stdout, '25100\n');
    assert.equal(recorded.records.length, 1);
    assert.equal(recorded.records[0].args[0].length, 32000);
    assert.equal(recorded.records[0].value, 25100);
    const replayed = run('replay', '[[1,2,1]]\n');
    assert.equal(replayed.stdout, '');
    assert.deepEqual(replayed.records, [{ value: 2, after: [[1, 2, 1]] }]);
  },
);

test(
  'records and replays methods with the structs, classes and enums of the file',
  { skip: !hasCompiler, timeout: 900_000 },
  (t) => {
    const plain = compile(t, MODELS)();
    assert.equal(plain.stdout, '2 1 7 2 5\n', plain.stderr);
    const record = (name) => {
      const ran = compile(t, probe(MODELS, name, 'record'))();
      assert.equal(ran.status, 0, ran.stderr);
      assert.equal(ran.stdout, plain.stdout);
      return ran.records.map(({ args, value, after }) => ({ args, value, after }));
    };
    const all = [
      { id: 1, customer: 'ada', items: [1, 2], level: 'high', at: { x: 1.5, y: 2 } },
      { id: 2, customer: 'bob', items: [], level: 'low', at: null },
      { id: 3, customer: 'ada "q" é', items: [7], level: 'high', at: null },
    ];
    const audits = record('audit');
    assert.equal(audits.length, 3);
    const [first, second] = audits;
    assert.deepEqual(first.args, [{ orders: all, calls: 0, name: 'shop' }, 'high', ['nobody']]);
    // The object the method was called on is compared after the call too.
    assert.deepEqual(first.after, [{ orders: all, calls: 1, name: 'shop' }, 'high', ['nobody']]);
    assert.deepEqual(first.value, {
      count: 2,
      byCustomer: { ada: [1], 'ada "q" é': [3] },
      last: all[2],
      version: 2,
    });
    assert.deepEqual(second.args.slice(1), ['high', ['ada', 'zed']]);
    assert.equal(second.args[0].calls, 1);

    const bumps = record('bump');
    assert.deepEqual(bumps, [
      { args: [{ total: 0, steps: [] }, 2], value: null, after: [{ total: 2, steps: [2] }, 2] },
      { args: [{ total: 2, steps: [2] }, 5], value: null, after: [{ total: 7, steps: [2, 5] }, 5] },
    ]);
    const points = [
      { x: 2, y: 3 },
      { x: 0, y: 1 },
    ];
    assert.deepEqual(record('tally'), [
      {
        args: [{ a: 1.5 }, points],
        value: { a: 5 },
        after: [{ a: 1.5 }, points],
      },
    ]);
    assert.deepEqual(record('make')[0].args, [2]);

    // The same inputs give the same answers, and a changed input a different one.
    const changed = structuredClone(first.args);
    changed[0].orders[1].level = 'high';
    changed[0].calls = 41;
    const replay = compile(t, probe(MODELS, 'audit', 'replay'));
    const again = replay(
      [first.args, second.args, changed].map((args) => JSON.stringify(args) + '\n').join(''),
    );
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stdout, '');
    assert.deepEqual(again.records[0], { value: first.value, after: first.after });
    assert.deepEqual(again.records[1], { value: second.value, after: second.after });
    assert.equal(again.records[2].value.count, 3);
    assert.equal(again.records[2].after[0].calls, 42);

    // Input that does not fit the declared types fails closed.
    for (const edit of [
      (args) => delete args[0].calls,
      (args) => (args[0].calls = 1.5),
      (args) => (args[1] = 'middle'),
      (args) => (args[0].orders[0].at = { x: 1 }),
      (args) => args.push(1),
    ]) {
      const bad = structuredClone(first.args);
      edit(bad);
      const failed = replay(JSON.stringify(bad) + '\n');
      assert.notEqual(failed.status, 0, JSON.stringify(bad));
      assert.deepEqual(failed.records, []);
    }

    const stepped = compile(t, probe(MODELS, 'bump', 'replay'))('[{"total":10,"steps":[1]},4]\n');
    assert.equal(stepped.status, 0, stepped.stderr);
    assert.deepEqual(stepped.records, [{ value: null, after: [{ total: 14, steps: [1, 4] }, 4] }]);
  },
);
