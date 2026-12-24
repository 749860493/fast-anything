import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { cfamily } from '../dist/calls/cfamily.js';

const example = (path) => readFileSync(new URL(`../examples/${path}`, import.meta.url), 'utf8');
const names = (text, file) => cfamily.discover(text, file).map((binding) => binding.name);
function bind(text, file, name) {
  const found = cfamily.discover(text, file).find((binding) => binding.name === name);
  assert.ok(found, `${name} should be discovered in ${file}`);
  return found;
}

function temporary(work) {
  const directory = mkdtempSync(join(tmpdir(), 'fa-cfamily-'));
  try {
    return work(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function compile(directory, [command, flags], file, text) {
  const source = join(directory, file);
  const binary = join(directory, `${file}.exe`);
  writeFileSync(source, text);
  const output = command === 'cl' ? [`/Fe:${binary}`] : ['-o', binary];
  const built = spawnSync(command, [...flags, source, ...output], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 120000,
  });
  return { binary, ok: built.status === 0, log: `${built.stdout}${built.stderr}` };
}

// A compiler counts as present only if it can really build a program here.
// C++ also needs its standard library: a clang older than the installed MSVC
// headers builds an empty program and then fails on the first include.
const usable = (file, candidates) => {
  const header = /\.(cpp|mm)$/.test(file) ? '#include <array>\n' : '';
  return candidates.filter((compiler) =>
    temporary((directory) => compile(directory, compiler, file, header + 'int main() { return 0; }\n').ok),
  );
};
const C = usable('probe.c', [
  ['gcc', ['-std=c11', '-O1']],
  ['clang', ['-std=c11', '-O1']],
  ['cl', ['/nologo', '/O1']],
]);
const CPP = usable('probe.cpp', [
  ['g++', ['-std=c++17', '-O1']],
  ['clang++', ['-std=c++17', '-O1']],
  ['cl', ['/nologo', '/O1', '/EHsc', '/std:c++17']],
]);
const CUDA = usable('probe.cu', [['nvcc', ['-O1']]]);

function execute(compiler, file, text, input) {
  return temporary((directory) => {
    const built = compile(directory, compiler, file, text);
    assert.ok(built.ok, `${compiler[0]}:\n${built.log}`);
    const output = join(directory, 'output.jsonl');
    const env = { ...process.env, FAST_ANYTHING_OUTPUT: output };
    if (input !== undefined) {
      env.FAST_ANYTHING_INPUT = join(directory, 'input.jsonl');
      writeFileSync(env.FAST_ANYTHING_INPUT, input);
    }
    const ran = spawnSync(built.binary, [], { env, encoding: 'utf8', timeout: 60000 });
    const lines = existsSync(output)
      ? readFileSync(output, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      : [];
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, lines };
  });
}

function probe(compiler, file, text, name, input) {
  const mode = input === undefined ? 'record' : 'replay';
  const probed = cfamily.instrument(text, file, bind(text, file, name), mode);
  return execute(compiler, file, probed, input);
}

const jsonl = (...cases) => cases.map((item) => `${JSON.stringify(item)}\n`).join('');
function mix(seed, n) {
  let state = BigInt(seed);
  for (let i = 0; i < n; i++) state = BigInt.asUintN(64, (state ^ (state >> 11n)) * 1099511628211n);
  return state.toString();
}

test('discovers the shipped C, C++ and CUDA host functions', () => {
  assert.deepEqual(cfamily.languages, ['c', 'cpp', 'cuda', 'objectivec']);
  assert.deepEqual(cfamily.discover(example('c/main.c'), 'main.c'), [
    { name: 'mix', line: 3, parameters: ['uint', 'int'], signature: 'uint64_tmix(uint64_t,int)' },
  ]);
  assert.deepEqual(bind(example('cpp/main.cpp'), 'main.cpp', 'unique_count').parameters, ['ints']);
  assert.deepEqual(names(example('cpp/mix.cpp'), 'mix.cpp'), ['mix']);
  assert.deepEqual(names(example('cuda/app.cu'), 'app.cu'), ['count_multiples']);
});

for (const [file, compiler] of [
  ['app.m', 'clang'],
  ['app.mm', 'clang++'],
]) {
  const source =
    '#include <stdio.h>\n@interface Fixture\n-(int)value;\n@end\nstatic int square(int x) {return x*x;}\nint main(void){printf("%d\\n",square(3));return 0;}\n';
  test('finds only C-compatible helpers between Objective-C declarations in ' + file, () => {
    assert.deepEqual(names(source, file), ['square']);
    assert.deepEqual(names(source.replace('@end', ''), file), []);
  });
  // This fixture exposes a plain C helper. It uses no Objective-C objects
  // or exceptions and should link on a clang host without libobjc.
  const [cc] = usable(file, [[compiler, ['-O1', '-fno-exceptions', '-fno-objc-exceptions']]]);
  test('replays a free function in ' + file, { skip: !cc }, () => {
    const capture = probe(cc, file, source, 'square');
    assert.equal(capture.status, 0, capture.stderr);
    assert.equal(capture.lines[0].value, 9);
    const replay = probe(cc, file, source, 'square', jsonl([-4], [0]));
    assert.deepEqual(replay.lines, [
      { value: 16, after: [-4] },
      { value: 0, after: [0] },
    ]);
  });
}

test('maps supported shapes, including namespaces and standard views', () => {
  const text = `#include <string>
#include <vector>
#include <span>
using std::string;
namespace a { namespace b {
double f(float x, bool y, const string &z) noexcept { return x; }
} }
[[nodiscard]] static std::vector<std::string> g(std::vector<std::string> v) { return v; }
void h(std::vector<uint32_t>& v, std::size_t& count) {}
int i(std::span<const long long> v, std::string_view s) { return 1'000; }
extern "C" { int j(const char *s) { return 0; } }
`;
  assert.deepEqual(
    cfamily.discover(text, 'x.cpp').map((binding) => [binding.name, binding.parameters]),
    [
      ['f', ['float', 'bool', 'string']],
      ['g', ['strings']],
      ['h', ['uints', 'uint']],
      ['i', ['ints', 'string']],
      ['j', ['string']],
    ],
  );
});

test('rejects device code, unbounded pointers, overloads and other unsafe shapes', () => {
  const text = `#include <vector>
template <class T> T first(T value) { return value; }
int twice(int a) { return a * 2; }
int twice(int a, int b) { return a + b; }
struct Box { int size(int a) { return a; } };
int Box::other(int a) { return a; }
int *leak(int n) { return 0; }
int sum(const int *values, int n) { return 0; }
int count(const char *text, int size) { return 0; }
void quiet(int a) {}
constexpr int fixed(int a) { return a; }
__global__ void kernel(int *out) {}
__device__ int device(int a) { return a; }
__host__ __device__ int both(int a) { return a; }
const std::vector<int> &same(const std::vector<int> &v) { return v; }
int unqualified(vector<int> v) { return 0; }
int floats(std::vector<float> v) { return 0; }
long double extended(long double x) { return x; }
int unnamed(long double) { return 0; }
int defaulted(int a, int b = 1) { return a + b; }
#if 0
int disabled(int a) { return a; }
#endif
const char *literal = "int fake(int a) { return a; }";
// int commented(int a) { return a; }
int pair(int *single, const double *rates, int count) { return 0; }
float dot(const float *a, const float *b, int n) { return 0; }
int kept(int a) { const char *s = "}{"; return a; /* } */ }
`;
  assert.deepEqual(names(text, 'x.cpp'), ['sum', 'floats', 'pair', 'dot', 'kept']);
  assert.deepEqual(names('int f(int a) { return a; }', 'x.h'), []);
  assert.deepEqual(names('inline int f(int a) { return a; }', 'x.c'), []);
  assert.deepEqual(names('int f(int a) { return a; }\n}', 'x.c'), []);
});

test('instruments the whole source and refuses a changed signature', () => {
  const text = 'static int add(int a, int b) { return a + b; }\nint main(void) { return add(1, -1); }\n';
  const target = bind(text, 'a.c', 'add');
  for (const mode of ['record', 'replay']) {
    const probed = cfamily.instrument(text, 'a.c', target, mode);
    assert.match(probed, /fa_original_add\(int a, int b\) \{ return a \+ b; \}/);
    assert.ok(probed.endsWith('\nint main(void) { return add(1, -1); }\n'));
  }
  const renamed = text.replace('int a, int b) { return a + b', 'int x, int y) { return y + x');
  assert.ok(cfamily.instrument(renamed, 'a.c', target, 'record'));
  const changed = text.replace('int b)', 'long b)');
  assert.equal(cfamily.instrument(changed, 'a.c', target, 'record'), undefined);
});

const STRUCTS_C = `#include <stdio.h>
#include <stddef.h>
typedef struct { float x, y; } Point;
typedef enum { SUM, MAX } Mode;
struct Stats { double total; int count; Point first; int hist[3]; };
static struct Stats audit(const Point *pts, size_t n, Mode mode, int *out, int len, double *scale) {
    struct Stats s = {0};
    size_t i;
    for (i = 0; i < n; i++) {
        double v = pts[i].x * *scale;
        if (mode == SUM) s.total += v; else if (v > s.total) s.total = v;
        s.hist[i % 3]++;
    }
    for (i = 0; i < (size_t)len; i++) out[i] += (int)i;
    s.count = (int)n;
    if (n) s.first = pts[0];
    *scale *= 2;
    return s;
}
static void shift(struct Stats *s, const struct Stats *by) { s->total += by->total; s->hist[1] += by->count; }
static double lone(const double *value) { return *value; }
int main(void) {
    Point pts[3] = {{1.5f, 2}, {0.25f, 4}, {3, 6}};
    int out[2] = {10, 20};
    double scale = 2;
    struct Stats a = audit(pts, 3, SUM, out, 2, &scale);
    struct Stats b = audit(pts, 2, MAX, out, 0, &scale);
    shift(&a, &b);
    printf("%g %d %g %d %d %g %g\\n", a.total, a.hist[1], b.total, out[1], a.count, scale, lone(&scale));
    return 0;
}
`;

test(
  'C replays structs, enums, buffers with a length and values behind a pointer',
  { skip: !C.length && 'no C compiler' },
  () => {
    assert.deepEqual(
      cfamily.discover(STRUCTS_C, 'app.c').map((b) => [b.name, b.parameters.join()]),
      [
        ['audit', 'json,uint,int,ints,int,float'],
        ['shift', 'json,json'],
      ],
    );
    const pts = [
      { x: 1.5, y: 2 },
      { x: 0.25, y: 4 },
      { x: 3, y: 6 },
    ];
    const first = { total: 9.5, count: 3, first: pts[0], hist: [1, 1, 1] };
    for (const compiler of C) {
      const plain = execute(compiler, 'app.c', STRUCTS_C);
      assert.equal(plain.stdout.trim(), '15.5 3 6 21 3 8 8');
      const recorded = probe(compiler, 'app.c', STRUCTS_C, 'audit');
      assert.equal(recorded.stdout, plain.stdout);
      assert.deepEqual(
        recorded.lines.map(({ args, value, after }) => ({ args, value, after })),
        [
          { args: [pts, 3, 0, [10, 20], 2, 2], value: first, after: [pts, 3, 0, [10, 21], 2, 4] },
          {
            args: [pts.slice(0, 2), 2, 1, [], 0, 4],
            value: { total: 6, count: 2, first: pts[0], hist: [1, 1, 0] },
            after: [pts.slice(0, 2), 2, 1, [], 0, 8],
          },
        ],
      );
      const replay = probe(
        compiler,
        'app.c',
        STRUCTS_C,
        'audit',
        jsonl([pts, 3, 0, [10, 20], 2, 2], [[], 0, 1, [7], 1, 1]),
      );
      assert.equal(replay.status, 0);
      assert.deepEqual(replay.lines, [
        { value: first, after: [pts, 3, 0, [10, 21], 2, 4] },
        {
          value: { total: 0, count: 0, first: { x: 0, y: 0 }, hist: [0, 0, 0] },
          after: [[], 0, 1, [7], 1, 2],
        },
      ]);
      // A length beyond what was sent, a missing member and a wrong member order all fail closed.
      for (const bad of [
        [pts.slice(0, 1), 3, 0, [], 0, 2],
        [[{ x: 1 }], 1, 0, [], 0, 2],
        [[{ y: 2, x: 1 }], 1, 0, [], 0, 2],
        [pts, 3, 0, [1], 2, 2],
      ])
        assert.equal(probe(compiler, 'app.c', STRUCTS_C, 'audit', jsonl(bad)).status, 70);
      const moved = probe(compiler, 'app.c', STRUCTS_C, 'shift');
      assert.deepEqual(moved.lines[0].after[0], { ...first, total: 15.5, hist: [1, 3, 1] });
    }
  },
);

test('C reads a struct from a header next to the source', () => {
  temporary((root) => {
    mkdirSync(join(root, 'src', 'inc'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'inc', 'mesh.h'),
      'struct Mesh { float co[3]; int faces; };\nstruct Hidden { int *p; };\n',
    );
    const text =
      '#include "inc/mesh.h"\nint faces(const struct Mesh *m) { return m->faces; }\nint hidden(const struct Hidden *h) { return 0; }\n';
    assert.deepEqual(names(text, 'src/a.c'), []);
    assert.deepEqual(
      cfamily.discover(text, 'src/a.c', root).map((b) => b.name),
      ['faces'],
    );
    const probed = cfamily.instrument(
      text,
      'src/a.c',
      cfamily.discover(text, 'src/a.c', root)[0],
      'replay',
      undefined,
      root,
    );
    assert.match(probed, /fa_key\(fa_pp, "faces"\)/);
  });
});

const STRUCTS_CPP = `#include <array>
#include <cstdio>
#include <string>
#include <vector>
namespace shop {
enum class Mode { Sum, Max };
struct Order { int id; std::vector<std::string> tags; double price; };
struct Report { double total = 0; std::vector<std::vector<int>> groups; std::array<float, 2> span; std::string label; };
Report audit(const std::vector<Order>& orders, std::vector<float> weights, Mode mode, Order* last, const double* rates, int count) {
    Report r;
    r.span = {0, 0};
    for (const auto& o : orders) {
        double v = o.price * weights[static_cast<size_t>(o.id) % weights.size()];
        if (mode == Mode::Sum) r.total += v; else if (v > r.total) r.total = v;
        r.groups.push_back({o.id, static_cast<int>(o.tags.size())});
        r.label += o.tags.empty() ? "" : o.tags[0];
    }
    for (int i = 0; i < count; i++) r.span[static_cast<size_t>(i) % 2] += static_cast<float>(rates[i]);
    if (!orders.empty()) *last = orders.back();
    last->id += 1;
    return r;
}
}
int main() {
    std::vector<shop::Order> orders = {{0, {"a", "b"}, 2.0}, {1, {"\\xc3\\xa9"}, 4.0}};
    shop::Order last{9, {}, 0.5};
    const double rates[3] = {0.5, 1.5, 2.0};
    auto r = shop::audit(orders, {1.5f, 0.25f}, shop::Mode::Sum, &last, rates, 3);
    std::printf("%g %zu %g %s %d\\n", r.total, r.groups.size(), r.span[0], r.label.c_str(), last.id);
    return 0;
}
`;

test(
  'C++ replays structs with vectors and strings, nested vectors, arrays and scoped enums',
  { skip: !CPP.length && 'no C++ compiler' },
  () => {
    assert.deepEqual(bind(STRUCTS_CPP, 'app.cpp', 'audit').parameters, [
      'json',
      'json',
      'int',
      'json',
      'json',
      'int',
    ]);
    const orders = [
      { id: 0, tags: ['a', 'b'], price: 2 },
      { id: 1, tags: ['é'], price: 4 },
    ];
    const args = [orders, [1.5, 0.25], 0, { id: 9, tags: [], price: 0.5 }, [0.5, 1.5, 2], 3];
    const value = {
      total: 4,
      groups: [
        [0, 2],
        [1, 1],
      ],
      span: [2.5, 1.5],
      label: 'aé',
    };
    const after = args.with(3, { ...orders[1], id: 2 });
    for (const compiler of CPP) {
      const plain = execute(compiler, 'app.cpp', STRUCTS_CPP);
      assert.equal(plain.stdout.trim(), '4 2 2.5 aé 2');
      const recorded = probe(compiler, 'app.cpp', STRUCTS_CPP, 'audit');
      assert.equal(recorded.stdout, plain.stdout);
      assert.deepEqual(
        recorded.lines.map(({ args, value, after }) => ({ args, value, after })),
        [{ args, value, after }],
      );
      const replay = probe(
        compiler,
        'app.cpp',
        STRUCTS_CPP,
        'audit',
        jsonl(args, args.with(2, 1).with(0, [])),
      );
      assert.equal(replay.status, 0);
      assert.deepEqual(replay.lines, [
        { value, after },
        {
          value: { total: 0, groups: [], span: [2.5, 1.5], label: '' },
          after: args.with(2, 1).with(0, []).with(3, { id: 10, tags: [], price: 0.5 }),
        },
      ]);
      assert.equal(probe(compiler, 'app.cpp', STRUCTS_CPP, 'audit', jsonl(args.with(5, 4))).status, 70);
    }
    // Private members, base classes, templates, pointers inside a struct and unions stay out.
    for (const type of [
      'class A { int v; };',
      'struct B { int v; }; struct A : B { int w; };',
      'template <class T> struct A { T v; };',
      'struct A { int *v; };',
      'union A { int v; float f; };',
      'struct A { int v : 3; };',
    ])
      assert.deepEqual(names(`${type}\nint work(const A& a) { return 1; }`, 'x.cpp'), [], type);
    assert.deepEqual(
      names(
        'class A { public: int v; int get() const { return v; } };\nint work(const A& a) { return a.v; }',
        'x.cpp',
      ),
      ['work'],
    );
  },
);

const CSOURCE = `#include <stdio.h>
#include <stdint.h>
uint64_t mix(uint64_t seed, int n) {
    for (int i = 0; i < n; i++) seed = (seed ^ (seed >> 11)) * 1099511628211ULL;
    return seed;
}
static int spaces(const char *text) {
    int total = 0;
    for (; *text; text++) total += *text == ' ';
    return total;
}
int main(void) {
    uint64_t first = mix(123, 5);
    uint64_t second = mix(7, 0);
    printf("%llu %llu\\n", (unsigned long long)first, (unsigned long long)second);
    printf("%d\\n", spaces("caf\\xc3\\xa9 \\"q\\" \\n"));
    printf("%d\\n", spaces("\\xff "));
    return 0;
}
`;

test(
  'records and replays C calls without changing the program',
  { skip: !C.length && 'no C compiler' },
  () => {
    for (const compiler of C) {
      const plain = execute(compiler, 'app.c', CSOURCE);
      const recorded = probe(compiler, 'app.c', CSOURCE, 'mix');
      assert.equal(recorded.status, 0);
      assert.equal(recorded.stdout, plain.stdout);
      assert.equal(recorded.stderr, '');
      assert.deepEqual(
        recorded.lines.map(({ args, value, after }) => ({ args, value, after })),
        [
          { args: [123, 5], value: mix(123, 5), after: [123, 5] },
          { args: [7, 0], value: '7', after: [7, 0] },
        ],
      );
      assert.ok(recorded.lines.every((line) => Number.isSafeInteger(line.ns) && line.ns >= 0));

      // Invalid UTF-8 is skipped while the application carries on.
      const text = probe(compiler, 'app.c', CSOURCE, 'spaces');
      assert.equal(text.stdout, plain.stdout);
      assert.deepEqual(
        text.lines.map((line) => line.args),
        [['café "q" \n']],
      );

      const cases = jsonl([1, 3], [Number.MAX_SAFE_INTEGER, 2]);
      const replayed = probe(compiler, 'app.c', CSOURCE, 'mix', cases);
      assert.equal(replayed.status, 0);
      assert.equal(replayed.stdout, '');
      assert.deepEqual(replayed.lines, [
        { value: mix(1, 3), after: [1, 3] },
        { value: mix(Number.MAX_SAFE_INTEGER, 2), after: [Number.MAX_SAFE_INTEGER, 2] },
      ]);

      for (const bad of ['[1,2147483648]', '[-1,1]', '[1.5,1]', '[1]', '[1,1,1]', 'system("x")']) {
        const failed = probe(compiler, 'app.c', CSOURCE, 'mix', `${bad}\n`);
        assert.equal(failed.status, 70, bad);
        assert.deepEqual(failed.lines, [], bad);
      }
    }
  },
);

const CPPSOURCE = `#include <cstdio>
#include <stdexcept>
#include <string>
#include <vector>
namespace app {
void bump(std::vector<int>& ids, int by) { for (int& id : ids) id += by; }
}
static std::vector<std::string> twice(const std::vector<std::string>& words) {
    std::vector<std::string> out;
    for (const auto& word : words) out.push_back(word + word);
    return out;
}
static long long depth(long long n) { return n <= 0 ? 0 : 1 + depth(n - 1); }
static int strict(int x) { if (x < 0) throw std::runtime_error("negative"); return x; }
static double half(double value) noexcept { return value / 2; }
static size_t length(const std::string& text) { return text.size(); }
int main() {
    std::vector<int> ids{1, 2};
    app::bump(ids, 3);
    std::printf("%d %d\\n", ids[0], ids[1]);
    std::printf("%zu\\n", twice({"a", "b"}).size());
    std::printf("%lld\\n", depth(3));
    try { for (int i = 0; i < 40; i++) strict(i); } catch (...) { std::puts("caught early"); }
    volatile double zero = 0;
    half(zero / zero);
    std::printf("%g\\n", half(3));
    std::printf("%d\\n", (int)length(std::string(3u * 1024 * 1024, 'x')));
    std::printf("%d\\n", (int)length("ok"));
    try { strict(-1); } catch (...) { std::puts("caught"); }
}
`;

test(
  'records and replays C++ mutation, containers and limits',
  { skip: !CPP.length && 'no C++ compiler' },
  () => {
    for (const compiler of CPP) {
      const plain = execute(compiler, 'app.cpp', CPPSOURCE);
      const record = (name) => {
        const run = probe(compiler, 'app.cpp', CPPSOURCE, name);
        assert.equal(run.status, 0, name);
        assert.equal(run.stdout, plain.stdout, name);
        return run.lines.map(({ args, value, after }) => ({ args, value, after }));
      };
      const replay = (name, ...cases) => probe(compiler, 'app.cpp', CPPSOURCE, name, jsonl(...cases));

      assert.deepEqual(record('bump'), [{ args: [[1, 2], 3], value: null, after: [[4, 5], 3] }]);
      assert.deepEqual(replay('bump', [[10, -10], 1], [[], 5]).lines, [
        { value: null, after: [[11, -9], 1] },
        { value: null, after: [[], 5] },
      ]);

      const words = ['é😀', 'q"\\\n\u0000'];
      assert.deepEqual(replay('twice', [words]).lines, [
        { value: words.map((word) => word + word), after: [words] },
      ]);
      const escaped = probe(compiler, 'app.cpp', CPPSOURCE, 'twice', '[["\\ud83d\\ude00\\u00e9"]]\n');
      assert.deepEqual(escaped.lines[0].value, ['😀é😀é']);

      assert.deepEqual(record('depth'), [{ args: [3], value: '3', after: [3] }]);
      assert.equal(record('strict').length, 16);
      assert.deepEqual(record('half'), [{ args: [3], value: 1.5, after: [3] }]);
      assert.deepEqual(record('length'), [{ args: ['ok'], value: '2', after: ['ok'] }]);

      const thrown = replay('strict', [-1]);
      assert.equal(thrown.status, 70);
      assert.deepEqual(thrown.lines, []);
    }
  },
);

test('replays the shipped C example before its workload', { skip: !C.length && 'no C compiler' }, () => {
  for (const compiler of C) {
    const run = probe(compiler, 'main.c', example('c/main.c'), 'mix', jsonl([123, 3]));
    assert.equal(run.stdout, '');
    assert.deepEqual(run.lines, [{ value: mix(123, 3), after: [123, 3] }]);
  }
});

test('replays the shipped C++ examples', { skip: !CPP.length && 'no C++ compiler' }, () => {
  for (const compiler of CPP) {
    const unique = probe(compiler, 'main.cpp', example('cpp/main.cpp'), 'unique_count', jsonl([[1, 2, 1]]));
    assert.deepEqual(unique.lines, [{ value: 2, after: [[1, 2, 1]] }]);
    const mixed = probe(compiler, 'mix.cpp', example('cpp/mix.cpp'), 'mix', jsonl([123, 3]));
    assert.deepEqual(mixed.lines, [{ value: mix(123, 3), after: [123, 3] }]);
  }
});

test('replays the CUDA host function', { skip: !CUDA.length && 'no nvcc' }, () => {
  const run = probe(CUDA[0], 'app.cu', example('cuda/app.cu'), 'count_multiples', jsonl([10, 3]));
  assert.equal(run.status, 0);
  assert.deepEqual(run.lines, [{ value: 4, after: [10, 3] }]);
});
