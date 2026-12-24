import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kotlin } from '../dist/calls/kotlin.js';

const found = (text) => kotlin.discover(text, 'P.kt').map((b) => [b.name, b.parameters.join()]);

test('finds methods of a class and functions over the types of the program', () => {
  const text = `package demo

data class Order(val id: Int, val customer: String)

class Shop(private val orders: List<Order>) : Any() {
  fun count(minimum: Double): Int { return orders.size }
  private fun group(all: Collection<Order>, limit: Int? = 3): Map<String, List<Int>> { return HashMap() }
  class Inner { fun hidden(names: MutableSet<String>) { names.clear() } }
}

fun plain(n: Int, ids: IntArray): Long { return n.toLong() }
fun first(orders: List<Order>): Order { return orders[0] }
fun touch(names: MutableSet<String>, scale: Double = 1.5) { names.clear() }
`;
  assert.deepEqual(found(text), [
    ['count', 'json,float'],
    ['group', 'json,json,json'],
    ['plain', 'int,ints'],
    ['first', 'json'],
    ['touch', 'json,float'],
  ]);
  const signature = (name) => kotlin.discover(text, 'P.kt').find((b) => b.name === name).signature;
  assert.equal(signature('count'), 'Shop.fun count ( minimum : Double ) : Int');
  assert.equal(signature('first'), 'fun first ( orders : List < Order > ) : Order');
});

test('leaves out what cannot be captured as data', () => {
  for (const member of [
    'fun <T> f(a: List<T>): Int { return 1 }',
    'fun f(a: Any): Int { return 1 }',
    'fun f(a: (Int) -> Int): Int { return 1 }',
    'fun f(a: List<*>): Int { return 1 }',
    'fun f(a: Comparable<in Order>): Int { return 1 }',
    'fun f(vararg a: Int): Int { return 1 }',
    'fun f(a: Order = Order(1)): Int { return 1 }',
    'suspend fun f(a: Order): Int { return 1 }',
    'inline fun f(a: Order): Int { return 1 }',
    'internal fun f(a: Order): Int { return 1 }',
    '@JvmName("g") fun f(a: Order): Int { return 1 }',
    '@Synchronized fun f(a: Order): Int { return 1 }',
    'fun f(a: Order): Int = 1',
    'fun f(a: Order): Sequence<Int> { return emptySequence() }',
    'fun f(a: Order): Int { return 1 }\nfun f(a: Order, b: Order): Int { return 2 }',
    'fun Order.f(a: Int): Int { return 1 }',
    'fun main(args: Array<String>) { }',
  ]) {
    for (const text of [
      `data class Order(val id: Int)\nclass Shop {\n${member}\n}`,
      `data class Order(val id: Int)\n${member}`,
    ]) {
      const names = found(text).map(([name]) => name);
      assert.ok(!names.includes('f') && !names.includes('main'), text);
    }
  }
  // A generic class, an interface, an `object` and a class inside another hold no probe.
  for (const holder of [
    'class Box<T>',
    'interface I',
    'object O',
    'enum class E',
    'class A { class B',
    'abstract class C',
  ])
    assert.deepEqual(
      found(
        `${holder} { fun f(a: String, b: Double): Int { return 1 } }${holder.includes('{') ? ' }' : ''}`,
      ),
      [],
      holder,
    );
  // A name of the language given another meaning by the file.
  assert.deepEqual(found('class String\nclass Shop { fun f(a: Double): Int { return 1 } }'), []);
});

const PROGRAM = `enum class Level { LOW, HIGH }
data class Point(val x: Double, val y: Float)
data class Order(val id: Int, val customer: String, val items: MutableList<Int>, val price: Long, val level: Level, val at: Point?)

class Report {
    var count = 0
    val byCustomer: MutableMap<String, MutableList<Long>> = LinkedHashMap()
    var ids = IntArray(0)
    var mark: Char? = null
}

open class Animal(val name: String)
class Dog(name: String) : Animal(name) { val legs = 4 }

class Shop(private val orders: List<Order>) {
    private var calls = 0

    fun audit(wanted: Level, skip: Set<String>, note: String?): Report {
        calls++
        val report = Report()
        val ids = ArrayList<Int>()
        for (order in orders) {
            if (order.level != wanted || order.customer in skip) continue
            report.count++
            report.byCustomer.getOrPut(order.customer) { ArrayList() }.add(order.price + 9007199254740993L)
            ids.add(order.id)
        }
        report.ids = ids.toIntArray()
        if (note != null) report.mark = 'é'
        return report
    }

    fun reset() {
        calls = 0
    }
}

fun legs(animal: Animal): Int { return if (animal is Dog) animal.legs else 0 }
fun twice(a: MutableList<Int>, b: MutableList<Int>): Int { a.add(1); return a.size + b.size }

fun main() {
    val orders = ArrayList<Order>()
    orders.add(Order(1, "ada", mutableListOf(1, 2), 1, Level.HIGH, Point(1.5, 0.5f)))
    orders.add(Order(2, "bob", mutableListOf(), 2, Level.LOW, null))
    orders.add(Order(3, "ada \\"q\\" ☃", mutableListOf(7), 3, Level.HIGH, null))
    val shop = Shop(orders)
    val first = shop.audit(Level.HIGH, sortedSetOf("nobody"), null)
    val second = shop.audit(Level.HIGH, sortedSetOf("ada"), "x")
    shop.reset()
    val shared = mutableListOf(5, 1)
    val twice = twice(shared, shared) + twice(ArrayList(), mutableListOf(5, 1))
    println("" + first.count + " " + second.count + " " + legs(Dog("rex")) + " " + legs(Animal("cat")) + " " + twice)
}
`;

function runner(t) {
  const target = fileURLToPath(new URL('../target', import.meta.url));
  const tools = join(target, 'toolchains');
  const jdks = join(tools, 'jdk-local');
  const javaBin = [
    'java',
    ...(existsSync(jdks) ? readdirSync(jdks).map((name) => join(jdks, name, 'bin', 'java')) : []),
  ].find((bin) => {
    const major = /version "(\d+)/.exec(spawnSync(bin, ['-version'], { encoding: 'utf8' }).stderr ?? '');
    return major && Number(major[1]) >= 17;
  });
  const windows = process.platform === 'win32';
  const local = join(tools, 'kotlin', 'kotlinc');
  const home = existsSync(local) ? local : undefined;
  const compiler = home ? join(home, 'bin', windows ? 'kotlinc.bat' : 'kotlinc') : 'kotlinc';
  const env = { ...process.env };
  if (javaBin && javaBin !== 'java') {
    env.JAVA_HOME = join(javaBin, '..', '..');
    env.PATH = join(javaBin, '..') + delimiter + (env.PATH ?? env.Path ?? '');
  }
  // The compiler is a script on every system: it runs through the shell.
  const compile = (args) =>
    spawnSync(`"${compiler}" ${args}`, { encoding: 'utf8', timeout: 600000, env, shell: true, cwd });
  mkdirSync(target, { recursive: true });
  const cwd = mkdtempSync(join(target, 'kotlin-calls-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  if (!javaBin || compile('-version').status !== 0) return;
  // The standard library sits next to the compiler.
  const library = home
    ? join(home, 'lib', 'kotlin-stdlib.jar')
    : process.env.KOTLIN_HOME && join(process.env.KOTLIN_HOME, 'lib', 'kotlin-stdlib.jar');
  if (!library || !existsSync(library)) return;
  const output = join(cwd, 'output.jsonl');
  const input = join(cwd, 'input.jsonl');
  return (text, lines) => {
    writeFileSync(join(cwd, 'Main.kt'), text);
    rmSync(output, { force: true });
    rmSync(join(cwd, 'out'), { recursive: true, force: true });
    if (lines) writeFileSync(input, lines.map((line) => JSON.stringify(line) + '\n').join(''));
    const built = compile('Main.kt -d out');
    if (built.status !== 0)
      return { status: built.status, stdout: '', stderr: built.stderr + built.stdout, rows: [] };
    const ran = spawnSync(
      javaBin,
      ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-cp', 'out' + delimiter + library, 'MainKt'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 300000,
        env: { ...env, FAST_ANYTHING_OUTPUT: output, FAST_ANYTHING_INPUT: input },
      },
    );
    const rows = existsSync(output)
      ? readFileSync(output, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      : [];
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr + built.stderr, rows };
  };
}

test('records and replays a method with data classes, collections and private state', (t) => {
  const run = runner(t);
  if (!run) return t.skip('no Kotlin compiler with a JDK 17 or later');
  const bind = (name) => kotlin.discover(PROGRAM, 'Main.kt').find((b) => b.name === name);
  const probe = (name, mode) => kotlin.instrument(PROGRAM, 'Main.kt', bind(name), mode);
  const plain = run(PROGRAM);
  assert.equal(plain.stdout.trim(), '2 1 4 0 9', plain.stderr);

  const recorded = run(probe('audit', 'record'));
  assert.equal(recorded.status, 0, recorded.stderr);
  // The probe adds no warning of its own to the build.
  assert.doesNotMatch(recorded.stderr, /warning:/);
  assert.equal(recorded.stdout, plain.stdout);
  assert.equal(recorded.rows.length, 2);
  const [first, second] = recorded.rows;
  const orders = [
    { id: 1, customer: 'ada', items: [1, 2], price: 1, level: 'HIGH', at: { x: 1.5, y: 0.5 } },
    { id: 2, customer: 'bob', items: [], price: 2, level: 'LOW', at: null },
    { id: 3, customer: 'ada "q" ☃', items: [7], price: 3, level: 'HIGH', at: null },
  ];
  assert.deepEqual(first.args, [{ orders, calls: 0 }, 'HIGH', ['nobody'], null]);
  assert.deepEqual(first.after[0], { orders, calls: 1 });
  assert.deepEqual(first.value, {
    count: 2,
    byCustomer: [
      ['ada', ['9007199254740994']],
      ['ada "q" ☃', ['9007199254740996']],
    ],
    ids: [1, 3],
    mark: null,
  });
  assert.deepEqual(second.args.slice(1), ['HIGH', ['ada'], 'x']);
  assert.equal(second.value.mark, 'é');

  // The same inputs give the same answers, and a changed input a different one.
  const changed = structuredClone(first.args);
  changed[0].orders[1].level = 'HIGH';
  changed[0].calls = 41;
  const replayed = run(probe('audit', 'replay'), [first.args, second.args, changed]);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.deepEqual(replayed.rows[0], { value: first.value, after: first.after });
  assert.deepEqual(replayed.rows[1], { value: second.value, after: second.after });
  assert.equal(replayed.rows[2].value.count, 3);
  assert.equal(replayed.rows[2].after[0].calls, 42);

  // Input that does not fit the declared types fails closed.
  for (const bad of [
    [{ orders }, 'HIGH', [], null],
    [{ orders, calls: 0, extra: 1 }, 'HIGH', [], null],
    [{ orders, calls: 1.5 }, 'HIGH', [], null],
    [{ orders, calls: 0 }, 'MIDDLE', [], null],
    [null, 'HIGH', [], null],
  ])
    assert.equal(run(probe('audit', 'replay'), [bad]).status, 2, JSON.stringify(bad));

  // A method that gives nothing back is recorded by what it leaves behind.
  const reset = run(probe('reset', 'record'));
  assert.equal(reset.stdout, plain.stdout);
  assert.deepEqual(
    reset.rows.map(({ args, value, after }) => [args[0].calls, value, after[0].calls]),
    [[2, null, 0]],
  );

  // A value of another class than the declared one, or one list passed twice, is never recorded.
  const animals = run(probe('legs', 'record'));
  assert.equal(animals.stdout, plain.stdout);
  assert.deepEqual(
    animals.rows.map((row) => [row.args, row.value]),
    [[[{ name: 'cat' }], 0]],
  );
  const lists = run(probe('twice', 'record'));
  assert.equal(lists.stdout, plain.stdout);
  assert.deepEqual(
    lists.rows.map(({ args, value, after }) => ({ args, value, after })),
    [{ args: [[], [5, 1]], value: 3, after: [[1], [5, 1]] }],
  );
  const again = run(probe('twice', 'replay'), [[[], [5, 1]]]);
  assert.deepEqual(again.rows, [{ value: 3, after: [[1], [5, 1]] }]);
});
