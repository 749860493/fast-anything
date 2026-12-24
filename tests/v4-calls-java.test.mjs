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
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { java } from '../dist/calls/java.js';

const found = (text) => java.discover(text, 'P.java').map((b) => [b.name, b.parameters.join()]);

test('finds instance methods and methods over the types of the program', () => {
  const text = `import java.util.*;
public class Shop {
  record Order(int id, String customer) {}
  private final List<Order> orders = new ArrayList<>();
  Shop(List<Order> orders) { this.orders.addAll(orders); }
  public int count(double minimum) { return orders.size(); }
  @Deprecated static Map<String, List<Integer>> group(Collection<Order> all, final Integer limit) throws java.io.IOException { return new HashMap<>(); }
  static long plain(int n, int[] ids) { return n; }
  static class Inner { void touch(Set<String> names) { names.clear(); } }
}`;
  assert.deepEqual(found(text), [
    ['count', 'json,float'],
    ['group', 'json,json'],
    ['plain', 'int,ints'],
    ['touch', 'json,json'],
  ]);
  assert.equal(java.discover(text, 'P.java')[0].signature, 'Shop.public int count ( double minimum )');
});

test('leaves out what cannot be captured as data', () => {
  for (const member of [
    'public <T> int f(List<T> a) { return 1; }',
    'public int f(Object a) { return 1; }',
    'public int f(Runnable a) { return 1; }',
    'public int f(java.util.function.Function<Integer, Integer> a) { return 1; }',
    'public int f(List<?> a) { return 1; }',
    'public int f(int... a) { return 1; }',
    'public int f(@Deprecated int a) { return 1; }',
    'public java.util.stream.Stream<Integer> f(int a) { return null; }',
    'public Optional<Integer> f(int a) { return null; }',
    'public abstract int f(Order a);',
    'public synchronized int f(Order a) { return 1; }',
    'public int f(Order a) { return 1; } public int f(Order a, Order b) { return 2; }',
    'public int f(Order a) { return 1; } interface I { int f(Order a); }',
    'void g() { class Local { int f(Order a) { return 1; } } }',
    'public Shop(Order a) { }',
    'public static void main(String[] args) { }',
  ]) {
    const names = found(`class Shop { record Order(int id) {} ${member} }`).map(([name]) => name);
    assert.ok(!names.includes('f') && !names.includes('main') && !names.includes('Shop'), member);
  }
  // A generic class and an interface hold no probe.
  assert.deepEqual(found('class Box<T> { int f(String a, double b) { return 1; } }'), []);
  assert.deepEqual(found('interface I { default int f(String a, double b) { return 1; } }'), []);
});

const PROGRAM = `import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

public class Main {
  enum Level { LOW, HIGH }
  record Point(double x, float y) {}
  record Order(int id, String customer, List<Integer> items, long price, Level level, Point at) {}

  static final class Report {
    int count;
    Map<String, List<Long>> byCustomer = new LinkedHashMap<>();
    int[] ids = new int[0];
    Character mark;
  }

  static class Animal { String name; Animal(String name) { this.name = name; } }
  static class Dog extends Animal { int legs = 4; Dog(String name) { super(name); } }

  static final class Shop {
    private final List<Order> orders;
    private int calls;
    Shop(List<Order> orders) { this.orders = orders; }

    Report audit(Level wanted, Set<String> skip, String note) {
      calls++;
      Report report = new Report();
      List<Integer> ids = new ArrayList<>();
      for (Order order : orders) {
        if (order.level() != wanted || skip.contains(order.customer())) continue;
        report.count++;
        report.byCustomer.computeIfAbsent(order.customer(), k -> new ArrayList<>()).add(order.price() + 9007199254740993L);
        ids.add(order.id());
      }
      report.ids = ids.stream().mapToInt(Integer::intValue).toArray();
      if (note != null) report.mark = 'é';
      return report;
    }
  }

  static int legs(Animal animal) { return animal instanceof Dog dog ? dog.legs : 0; }
  static int twice(List<Integer> a, List<Integer> b) { a.add(1); return a.size() + b.size(); }

  public static void main(String[] args) {
    List<Order> orders = new ArrayList<>();
    orders.add(new Order(1, "ada", new ArrayList<>(List.of(1, 2)), 1, Level.HIGH, new Point(1.5, 0.5f)));
    orders.add(new Order(2, "bob", new ArrayList<>(), 2, Level.LOW, null));
    orders.add(new Order(3, "ada \\"q\\" ☃", new ArrayList<>(List.of(7)), 3, Level.HIGH, null));
    Shop shop = new Shop(orders);
    Report first = shop.audit(Level.HIGH, new TreeSet<>(Set.of("nobody")), null);
    Report second = shop.audit(Level.HIGH, new TreeSet<>(Set.of("ada")), "x");
    List<Integer> shared = new ArrayList<>(List.of(5, 1));
    int twice = twice(shared, shared) + twice(new ArrayList<>(), new ArrayList<>(List.of(5, 1)));
    System.out.println(first.count + " " + second.count + " " + legs(new Dog("rex")) + " " + legs(new Animal("cat")) + " " + twice);
  }
}
`;

function runner(t) {
  const target = fileURLToPath(new URL('../target', import.meta.url));
  const local = join(target, 'toolchains', 'jdk-local');
  const candidates = [
    'java',
    ...(existsSync(local) ? readdirSync(local).map((name) => join(local, name, 'bin', 'java')) : []),
  ];
  const javaBin = candidates.find((bin) => {
    const major = /version "(\d+)/.exec(spawnSync(bin, ['-version'], { encoding: 'utf8' }).stderr ?? '');
    return major && Number(major[1]) >= 17;
  });
  if (!javaBin) return;
  mkdirSync(target, { recursive: true });
  const cwd = mkdtempSync(join(target, 'java-calls-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const output = join(cwd, 'output.jsonl');
  const input = join(cwd, 'input.jsonl');
  return (text, lines) => {
    writeFileSync(join(cwd, 'Main.java'), text);
    rmSync(output, { force: true });
    if (lines) writeFileSync(input, lines.map((line) => JSON.stringify(line) + '\n').join(''));
    const ran = spawnSync(javaBin, ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', 'Main.java'], {
      cwd,
      encoding: 'utf8',
      timeout: 300000,
      env: { ...process.env, FAST_ANYTHING_OUTPUT: output, FAST_ANYTHING_INPUT: input },
    });
    const rows = existsSync(output)
      ? readFileSync(output, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      : [];
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, rows };
  };
}

test('records and replays an instance method with records, collections and private state', (t) => {
  const run = runner(t);
  if (!run) return t.skip('no JDK 17 or later');
  const bind = (name) => java.discover(PROGRAM, 'Main.java').find((b) => b.name === name);
  const probe = (name, mode) => java.instrument(PROGRAM, 'Main.java', bind(name), mode);
  const plain = run(PROGRAM);
  assert.equal(plain.stdout.trim(), '2 1 4 0 9', plain.stderr);

  const recorded = run(probe('audit', 'record'));
  assert.equal(recorded.status, 0, recorded.stderr);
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
    [{ orders, calls: 0 }, 'HIGH', [], 7],
    [null, 'HIGH', [], null],
  ])
    assert.equal(run(probe('audit', 'replay'), [bad]).status, 2, JSON.stringify(bad));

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
});
