import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { java } from '../dist/calls/java.js';
import { csharp } from '../dist/calls/csharp.js';
import { kotlin } from '../dist/calls/kotlin.js';

for (const [adapter, file, expected] of [
  [java, 'java/Main.java', [['uniqueCount', 3, ['ints']]]],
  [csharp, 'csharp/Main.cs', [['UniqueCount', 5, ['ints']]]],
  [
    kotlin,
    'kotlin/src/main/kotlin/demo/Fuzzy.kt',
    [
      ['levenshtein', 6, ['string', 'string']],
      ['normalize', 20, ['string']],
      ['findDuplicates', 23, ['strings', 'int']],
    ],
  ],
]) {
  test(file + ' exposes only supported declarations and binds the selected signature again', () => {
    const source = readFileSync(new URL('../examples/' + file, import.meta.url), 'utf8');
    const found = adapter.discover(source, file);
    assert.deepEqual(
      found.map((b) => [b.name, b.line, b.parameters]),
      expected,
    );
    for (const binding of found) {
      for (const mode of ['record', 'replay']) {
        const code = adapter.instrument(source, file, binding, mode);
        assert.ok(code.includes('FAST_ANYTHING_OUTPUT'));
        assert.equal(code.includes('FAST_ANYTHING_INPUT'), mode === 'replay');
        assert.equal(adapter.instrument(code, file, binding, mode), undefined);
        for (const mutation of [
          { line: 9999 },
          { name: 'other' },
          { parameters: ['json'] },
          { signature: 'unknown' },
        ]) {
          assert.equal(adapter.instrument(source, file, { ...binding, ...mutation }, mode), undefined);
        }
      }
    }
  });
}

test('skips comments, raw text, quoted declarations and interpolations with nested strings', () => {
  const hidden = 'static int fake(int x) { return x; }';
  const real = 'static int f(int[] a) { return a[0]; }';
  const code =
    'class P { // ' +
    hidden +
    '\n/* ' +
    hidden +
    ' */\nString msg = """\n' +
    hidden +
    '\n""";\n' +
    real +
    ' }';
  assert.deepEqual(
    java.discover(code, 'P.java').map((b) => b.name),
    ['f'],
  );
  const cs =
    'namespace A.B { class P { string msg = @" "" ' +
    hidden +
    '"; string s = $" {Call("abc")} "; ' +
    real +
    ' } }';
  assert.deepEqual(
    csharp.discover(cs, 'P.cs').map((b) => b.name),
    ['f'],
  );
  const kt =
    '/* /* inner */ fun fake(a: Int): Int { return a } */\nval text = " ${call("a")} fun fake(a: Int): Int { return a }"\nprivate fun f(a: IntArray): Int {return a[0]}';
  assert.deepEqual(
    kotlin.discover(kt, 'P.kt').map((b) => b.name),
    ['f'],
  );
});

test('rejects ambiguous overloads, shadowing, local methods and malformed declarations', () => {
  for (const [adapter, file, sources] of [
    [
      java,
      'P.java',
      [
        'class P {static int f(int x){return x;} static int f(double x){return 1;}}',
        'class P {static int f(int f){return f;}}',
        'class P {static void f(Object[] a){}}',
        'class P<T> {int f(int x){return x;}}',
        'class P {static void f(){} String __faCallsValue;}',
        'class P {static void f(){} /*',
        'class P {static void f(){}',
        'class P {static void f(){}} class Q {static void f(){}}',
        'class P {static void f(){}} \\u002f\\u002f',
      ],
    ],
    [
      csharp,
      'P.cs',
      [
        'class P {static int F(int x)=>x; static int F(double x)=>0;}',
        'class P {static int F(int x)=>x; static int F<T,U>(T x)=>0;}',
        'class P {static void Main(){static int Local(int x)=>x;}}',
        'class P {static void F(ref int x){}}',
        'class P {static int F(int x){ System.Func<int,int> F = y => y; return F(x); }}',
        '#if DEBUG\nclass P {static void F(){}}\n#endif',
      ],
    ],
    [
      kotlin,
      'P.kt',
      [
        'fun f(x: Int): Int {return x}\nfun f(x: Double): Int {return 1}',
        'fun f(x: Int): Int {return x}\nfun `f`(x: Double): Int {return 1}',
        'class C<T> { fun f(x: Int): Int {return x} }',
        'fun main() { fun f(x: Int): Int {return x} }',
        'suspend fun f(x: Int): Int {return x}',
        'fun f(x: Int = read()): Int {return x}',
        'fun Int.f(x: Int): Int {return x}',
        'typealias Int = Long\nfun f(x: Int): Int {return x}',
      ],
    ],
  ]) {
    for (const source of sources) assert.deepEqual(adapter.discover(source, file), [], source);
  }
  // A class of the program named like a built-in type is read as the program's own.
  assert.deepEqual(
    java.discover('class String {} class P {static void f(String s){}}', 'P.java').map((b) => b.parameters),
    [['json']],
  );
  // Kotlin methods of a class and nullable values go to the reader that walks the program's types.
  assert.deepEqual(
    kotlin.discover('class C { fun f(x: Int): Int {return x} }', 'P.kt').map((b) => b.parameters),
    [['json', 'int']],
  );
  assert.deepEqual(
    kotlin.discover('fun f(x: Int?): Int {return 0}', 'P.kt').map((b) => b.parameters),
    [['json']],
  );
});

test('signature includes method types, preserves line positions and ignores body and whitespace', () => {
  const original = 'class Sample {static int read(int[] x) { return x[0]; }}';
  const [before] = java.discover(original, 'Sample.java');
  const [after] = java.discover(
    'class Sample {\r\n static /* hi */ int \n read ( int [ ] x ) {return 1;} }',
    'Sample.java',
  );
  assert.equal(after.signature, before.signature);
  assert.equal(after.line, 2);
  assert.notEqual(
    java.discover(original.replace('int[]', 'long[]'), 'Sample.java')[0].signature,
    before.signature,
  );
  for (const [adapter, file, source, params] of [
    [java, 'P.java', 'class P {static void f(final long[] x, String[] y) {}}', ['ints', 'strings']],
    [java, 'P.java', 'class P {static void f() {}}', []],
    [java, 'P.java', 'class P {static void f(long[] x) throws java.io.IOException {}}', ['ints']],
    [csharp, 'P.cs', 'class P {public static uint F(ulong[] x, uint y) => y;}', ['uints', 'uint']],
    [csharp, 'P.cs', 'static void change(ulong[] x) => x[0] = 1; change(new ulong[]{1});', ['uints']],
    [kotlin, 'P.kt', 'fun f(a: Int, b: IntArray, c: Boolean) { if(c) b[0]=a }', ['int', 'ints', 'bool']],
  ]) {
    const [found] = adapter.discover(source, file);
    assert.deepEqual(found.parameters, params);
    assert.ok(adapter.instrument(source, file, found, 'replay'));
  }
});
