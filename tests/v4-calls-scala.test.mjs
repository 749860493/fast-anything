import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { scala } from '../dist/calls/scala.js';

const found = (text, file = 'A.scala') => scala.discover(text, file);
const summary = (text) => found(text).map((b) => [b.name, b.parameters]);
const wrap = (body) => `object A {\n  ${body}\n}\n`;

const classic = `//> using scala 2.13
package demo

import scala.annotation.tailrec
import scala.collection.mutable.{ArrayBuffer, ListBuffer}

object Kernels {
  val quote = '"'
  val text = s"""def fake(x: Int): Int = \${ "}" } """"

  @tailrec
  private def count(n: Int, total: Long): Long =
    if (n <= 0) total else count(n - 1, total + 1)

  def merge(
      left: Array[Int],
      right: List[Long],
      flag: Boolean = true,
  ): Array[Long] = ???

  object Nested extends AnyRef {
    /* outer /* def hidden(x: Int): Int = x */ comment */
    private[demo] final def sign(v: Int): Boolean = v < 0
    def reset(values: Array[Long]): Unit = {
      values(0) = 0L
    }
  }
}
`;

test('discovers typed object methods in braced syntax', () => {
  assert.deepEqual(summary(classic), [
    ['count', ['int', 'int']],
    ['merge', ['ints', 'ints', 'bool']],
    ['sign', ['int']],
    ['reset', ['ints']],
  ]);
  for (const b of found(classic))
    assert.match(classic.split('\n')[b.line - 1], new RegExp('def ' + b.name));
  assert.match(found(classic)[2].signature, /^Kernels\.Nested\./);
});

test('discovers methods of nested objects in indentation syntax', () => {
  const text = `package demo

object Outer
    extends AnyRef:
  private object Inner:
    def total(values: List[Int]): Long =
      values.foldLeft(0L)(_ + _)
    end total
  end Inner

  def even(n: Int): Boolean = n % 2 == 0
end Outer
`;
  assert.deepEqual(summary(text), [
    ['total', ['ints']],
    ['even', ['int']],
  ]);
  assert.match(found(text)[0].signature, /^Outer\.Inner\./);
});

test('rejects declarations outside the supported subset', () => {
  assert.equal(found(wrap('def f(x: Int): Int = x')).length, 1);
  for (const declaration of [
    'def f(x: Int): Int = x\n  def f(x: Long): Long = x',
    'def f[T](x: Int): Int = x',
    'def f(x: Int)(y: Int): Int = x',
    'def f(implicit x: Int): Int = x',
    'def f(using x: Int): Int = x',
    'def f(x: => Int): Int = x',
    'def f(x: Int*): Int = 0',
    'def f(x: Char): Int = 0',
    'def f(x: Int) = x',
    'def f(x: Int) {\n  }',
    'def f(x: Int): Int\n  val y = 1',
    'def f(x: Int): Future[Int] = ???',
    'def f: Int = 1',
    'def f(f: Int): Int = f',
    'inline def f(x: Int): Int = x',
    'implicit def f(x: Int): Boolean = true',
    'def main(x: Int): Int = x',
  ])
    assert.deepEqual(found(wrap(declaration)), [], declaration);

  const method = 'def f(x: Int): Int = x';
  for (const text of [
    `class A {\n  ${method}\n}`,
    `trait A {\n  ${method}\n}`,
    `class A:\n  ${method}\n`,
    `${method}\n`,
    `object A { ${method} }`,
    `package object a {\n  ${method}\n}`,
    `package a {\n  object A {\n    ${method}\n  }\n}`,
    `class B {\n  object A {\n    ${method}\n  }\n}`,
    `object A {\n  def g(s: Char): Int = {\n    ${method}\n    f(1)\n  }\n}`,
    `object A:\n  def g(s: Char): Int =\n    ${method}\n    f(1)\n`,
    `object A {\n  val r = new Runnable {\n    ${method}\n  }\n}`,
    `object A:\n  extension (s: Char)\n    ${method}\n`,
    `import java.util.List\n${wrap(method)}`,
    `import java.util.*\n${wrap(method)}`,
    `class Int\n${wrap(method)}`,
    wrap(`val x = <a>'</a>\n  ${method}`),
    wrap(`val x = 'symbol\n  ${method}`),
    wrap(`val x = "${method}`),
    wrap(`val x = "${method}"`),
  ])
    assert.deepEqual(found(text), [], text);
  assert.deepEqual(found(wrap(method), 'A.sc'), []);
  assert.deepEqual(found(wrap(method), 'A.java'), []);
});

test('instruments only the current declaration and leaves its body in place', () => {
  const text = wrap('def f(x: Int): Int =\n    x + 1');
  const [binding] = found(text);
  for (const mode of ['record', 'replay']) {
    const out = scala.instrument(text, 'A.scala', binding, mode);
    assert.ok(
      out.includes('def f(x: Int): Int = if (__faCalls.claim()) __faCallsProbe(x) else \n    x + 1\n}'),
    );
    assert.match(
      out,
      /\n {2}@_root_\.scala\.annotation\.nowarn private def __faCallsProbe\(x: Int\): Int = /,
    );
    assert.deepEqual(found(out), []);
  }
  const moved = wrap('def f( x : Int ) :  Int = x * 2');
  assert.equal(found(moved)[0].signature, binding.signature);
  for (const stale of [text.replace('x: Int', 'x: Long'), '\n' + text, wrap('def g(x: Int): Int = x')])
    assert.equal(scala.instrument(stale, 'A.scala', binding, 'record'), undefined);
  assert.equal(
    scala.instrument(text, 'A.scala', { ...binding, parameterLengths: [1] }, 'record'),
    undefined,
  );
});

// Each scenario: recorded rows, replay argument arrays and their expected rows.
function exercise(t, variable, compiler, main, text, scenarios) {
  const classpath = process.env[variable]
    ?.split(delimiter)
    .filter(Boolean)
    .map((entry) => resolve(entry))
    .join(delimiter);
  if (!classpath || spawnSync('java', ['-version']).status !== 0)
    return t.skip(variable + ' or Java is unavailable');
  const cwd = mkdtempSync(join(tmpdir(), 'fa-scala-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const input = join(cwd, 'input.jsonl'),
    output = join(cwd, 'output.jsonl'),
    classes = join(cwd, 'classes');
  const env = { ...process.env, FAST_ANYTHING_INPUT: input, FAST_ANYTHING_OUTPUT: output };
  function java(args, status = 0) {
    const result = spawnSync('java', args, { cwd, env, encoding: 'utf8', timeout: 180_000 });
    assert.equal(result.status, status, [result.error, result.stdout, result.stderr].join('\n'));
    return result;
  }
  const start = (status) => java(['-cp', classes + delimiter + classpath, main], status);
  const rows = () =>
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const bindings = found(text, 'Program.scala');
  assert.deepEqual(
    bindings.map((b) => b.name),
    Object.keys(scenarios),
  );
  for (const binding of bindings) {
    const scenario = scenarios[binding.name];
    for (const mode of ['record', 'replay']) {
      rmSync(classes, { recursive: true, force: true });
      mkdirSync(classes);
      writeFileSync(join(cwd, 'Program.scala'), scala.instrument(text, 'Program.scala', binding, mode));
      java(['-cp', classpath, compiler, '-usejavacp', '-d', classes, 'Program.scala']);
      writeFileSync(output, '');
      writeFileSync(input, scenario.input.map((args) => JSON.stringify(args)).join('\n') + '\n');
      const result = start(0);
      assert.equal(result.stderr, '');
      if (mode === 'record') {
        assert.equal(result.stdout.trim(), 'done');
        const calls = rows().map(({ ns, ...row }) => {
          assert.ok(Number.isSafeInteger(ns) && ns >= 0);
          return row;
        });
        assert.deepEqual(calls, scenario.recorded);
      } else {
        assert.equal(result.stdout, '');
        assert.deepEqual(rows(), scenario.replayed);
      }
    }
    for (const invalid of scenario.invalid ?? []) {
      writeFileSync(input, invalid + '\n');
      writeFileSync(output, '');
      const failed = start(2);
      assert.equal(failed.stdout + failed.stderr, '', invalid);
      assert.equal(readFileSync(output, 'utf8'), '', invalid);
    }
  }
}

const program = `package demo

import scala.annotation.tailrec

object Calc {
  def update(n: Int, ids: Array[Int], other: Array[Int], items: List[Int], replace: Boolean, stamp: Long = 11L): Long = {
    if (n == 3) update(2, ids, other, items, replace, stamp)
    else {
      if (n == -99) throw new IllegalStateException()
      if (ids.nonEmpty) ids(0) += n
      if (replace && items.nonEmpty) ids(ids.length - 1) = items.head
      if (n == 2) Long.MaxValue else stamp
    }
  }

  @tailrec
  private[demo] final def count(n: Int, total: Long): Long =
    if (n <= 0) total else count(n - 1, total + 1)

  def reverse(values: Array[Long]): Unit = {
    var i = 0
    while (i < values.length / 2) {
      val kept = values(i)
      values(i) = values(values.length - 1 - i)
      values(values.length - 1 - i) = kept
      i += 1
    }
  }

  def positive(values: List[Long], strict: Boolean): List[Long] =
    values
      .filter(v => if (strict) v > 0 else v >= 0)
}

object Main {
  def main(args: Array[String]): Unit = {
    val shared = new Array[Int](0)
    Calc.update(0, shared, shared, Nil, false)
    Calc.update(0, shared, new Array[Int](0), Nil, false, Long.MaxValue)
    Calc.update(0, shared, new Array[Int](400000), Nil, false)
    try { Calc.update(-99, shared, new Array[Int](0), Nil, false) }
    catch { case _: IllegalStateException => () }
    for (_ <- 0 until 20) {
      val ids = Array(-5, 1)
      val result = Calc.update(3, ids, new Array[Int](0), List(7), true)
      assert(result == Long.MaxValue && ids(0) == -3 && ids(1) == 7)
    }
    assert(Calc.count(1000000, 0L) == 1000000L)
    val values = Array(1L, 2L, 3L)
    Calc.reverse(values)
    assert(values(0) == 3L)
    assert(Calc.positive(List(-1L, 0L, 2L), true) == List(2L))
    println("done")
  }
}
`;

test('Scala 2.13 records and replays results, mutations, recursion and failures', (t) => {
  const wide = '9223372036854775807';
  const call = [3, [-5, 1], [], [7], true, 11];
  const after = [3, [-3, 7], [], [7], true, 11];
  const empty = [-1, [], [], [], false, -42];
  const large = [-2, [-1, 0], [3], [5], true, Number.MAX_SAFE_INTEGER];
  const count = { args: [1000000, 0], value: 1000000, after: [1000000, 0] };
  const reverse = { args: [[1, 2, 3]], value: null, after: [[3, 2, 1]] };
  const positive = { args: [[-1, 0, 2], true], value: [2], after: [[-1, 0, 2], true] };
  exercise(t, 'SCALA_CLASSPATH', 'scala.tools.nsc.Main', 'demo.Main', program, {
    update: {
      recorded: Array(16).fill({ args: call, value: wide, after }),
      input: [call, empty, large],
      replayed: [
        { value: wide, after },
        { value: -42, after: empty },
        { value: Number.MAX_SAFE_INTEGER, after: [-2, [-3, 5], [3], [5], true, Number.MAX_SAFE_INTEGER] },
      ],
      invalid: [
        '[1,[]]',
        JSON.stringify(empty.with(0, -99)),
        JSON.stringify(empty.with(0, 2147483648)),
        JSON.stringify(empty.with(5, Number.MAX_SAFE_INTEGER + 1)),
        JSON.stringify(empty.with(1, [null])),
        '[1,[1,],[],[],false,0]',
        JSON.stringify(empty) + ';sys.exit(0)',
      ],
    },
    count: {
      recorded: [count],
      input: [count.args, [0, -3]],
      replayed: [
        { value: 1000000, after: count.args },
        { value: -3, after: [0, -3] },
      ],
    },
    reverse: {
      recorded: [reverse],
      input: [[[4, 5]], [[]]],
      replayed: [
        { value: null, after: [[5, 4]] },
        { value: null, after: [[]] },
      ],
    },
    positive: {
      recorded: [positive],
      input: [[[0, -2], false]],
      replayed: [{ value: [0], after: [[0, -2], false] }],
    },
  });
});

const indented = `object Calc:
  object Kernel:
    def total(values: List[Int], seed: Long): Long =
      var sum = seed
      for value <- values do
        sum += value
      sum
    end total

    def clear(values: Array[Int]): Unit =
      var i = 0
      while i < values.length do
        values(i) = 0
        i += 1

    def zero(n: Int): Boolean = n match
      case 0 => true
      case _ => false
  end Kernel
end Calc

object Main:
  def main(args: Array[String]): Unit =
    assert(Calc.Kernel.total(List(1, 2, 3), 1L) == 7L)
    val values = Array(1, 2)
    Calc.Kernel.clear(values)
    assert(values.sum == 0)
    assert(Calc.Kernel.zero(0))
    println("done")
`;

test('Scala 3 indentation syntax records and replays', (t) => {
  exercise(t, 'SCALA3_CLASSPATH', 'dotty.tools.dotc.Main', 'Main', indented, {
    total: {
      recorded: [{ args: [[1, 2, 3], 1], value: 7, after: [[1, 2, 3], 1] }],
      input: [[[4], -1]],
      replayed: [{ value: 3, after: [[4], -1] }],
    },
    clear: {
      recorded: [{ args: [[1, 2]], value: null, after: [[0, 0]] }],
      input: [[[9]]],
      replayed: [{ value: null, after: [[0]] }],
    },
    zero: {
      recorded: [{ args: [0], value: true, after: [0] }],
      input: [[5]],
      replayed: [{ value: false, after: [5] }],
    },
  });
});
