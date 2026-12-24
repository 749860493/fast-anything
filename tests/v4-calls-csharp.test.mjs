import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { csharp } from '../dist/calls/csharp.js';

const found = (text) => csharp.discover(text, 'P.cs').map((b) => [b.name, b.parameters.join()]);

test('finds instance methods and methods over the types of the project', () => {
  const text = `namespace Demo;
public record Order(int Id, string Customer);
public class Shop {
  private readonly List<Order> orders = new();
  public Shop(List<Order> orders) => this.orders = orders;
  public int Count(double minimum) { return orders.Count; }
  [Obsolete] internal static Dictionary<string, List<int>> Group(IEnumerable<Order> all, int? limit = null) => new();
  public (int, string) Pair(Order? order, int[] ids) => (1, "");
  static long Plain(int n, int[] ids) { return n; }
  class Inner { public void Touch(HashSet<string> names) { names.Clear(); } }
}`;
  assert.deepEqual(found(text), [
    ['Count', 'json,float'],
    ['Group', 'json,json'],
    ['Pair', 'json,json,ints'],
    ['Plain', 'int,ints'],
    ['Touch', 'json,json'],
  ]);
});

test('leaves out what cannot be captured as data', () => {
  for (const member of [
    'public async Task<int> F(int a) { return a; }',
    'public Task<int> F(int a) { return null!; }',
    'public virtual int F(int a) { return a; }',
    'public override int F(int a) { return a; }',
    'public int F(ref int a) { return a; }',
    'public int F(out int a) { a = 1; return a; }',
    'public int F(params int[] a) { return 1; }',
    'public int F(Func<int, int> a) { return 1; }',
    'public int F(object a) { return 1; }',
    'public int F<T>(T a) { return 1; }',
    'public IEnumerable<int> F(int a) { yield return a; }',
    'public unsafe int F(int* a) { return 1; }',
    'public int F(int a) { return a; } public int F(long a) { return 1; }',
    'public static int operator +(P a, int b) { return 1; }',
    'public int this[int a] { get { return a; } }',
    'public P(int a) { }',
    'int IFace.F(int a) { return a; }',
    'public int F(Span<int> a) { return 1; }',
    'public int F(int a);',
  ])
    assert.deepEqual(found(`class P { ${member} }`), [], member);
  // A generic class, a struct and an interface hold no probe.
  assert.deepEqual(found('class P<T> { public int F(List<int> a) { return 1; } }'), []);
  assert.deepEqual(found('struct P { public int F(List<int> a) { return 1; } }'), []);
  assert.deepEqual(found('interface P { int F(List<int> a) { return 1; } }'), []);
  assert.deepEqual(found('class P { public int F(List<int> a) { return 1; } }'), [['F', 'json,json']]);
});

const PROGRAM = `using System;
using System.Collections.Generic;
namespace Demo;

public enum Level { Low, High }
public struct Point { public float X; public double Y; }
public record Order(int Id, string Customer, List<int> Items, decimal Price, Level Level, Point? At);
public class Animal { public string Name = ""; }
public class Dog : Animal { public int Legs = 4; }

public class Report {
  public int Count { get; set; }
  public Dictionary<string, List<long>> ByCustomer { get; } = new();
  public HashSet<int> Ids = new();
  public (int, string) Last;
  public DateTime When;
  public char? Mark;
}

public class Shop {
  private readonly List<Order> orders;
  private int calls;
  public Shop(List<Order> orders) { this.orders = orders; }

  public Report Audit(Level wanted, IReadOnlyList<string> skip, string? note) {
    calls++;
    var report = new Report { When = new DateTime(2026, 1, 2, 3, 4, 5, DateTimeKind.Utc), Mark = note == null ? null : 'é' };
    foreach (var order in orders) {
      if (order.Level != wanted || ((IList<string>)skip).Contains(order.Customer)) continue;
      report.Count++;
      report.Ids.Add(order.Id);
      if (!report.ByCustomer.TryGetValue(order.Customer, out var list)) report.ByCustomer[order.Customer] = list = new List<long>();
      list.Add(order.Id + 9007199254740993L);
      report.Last = (order.Items.Count, order.Customer);
    }
    return report;
  }

  public static int Legs(Animal animal) { return animal is Dog dog ? dog.Legs : 0; }
  public static int Twice(List<int> a, List<int> b) { a.Add(1); return a.Count + b.Count; }
}

public static class Program {
  public static void Main() {
    var orders = new List<Order> {
      new Order(1, "ada", new List<int> { 1, 2 }, 9.50m, Level.High, new Point { X = 1.5f, Y = 0.1 }),
      new Order(2, "bob", new List<int>(), 1m, Level.Low, null),
      new Order(3, "ada \\"q\\" ☃", new List<int> { 7 }, 0.25m, Level.High, null),
    };
    var shop = new Shop(orders);
    var first = shop.Audit(Level.High, new[] { "nobody" }, null);
    var second = shop.Audit(Level.High, new List<string> { "ada" }, "x");
    var shared = new List<int> { 5 };
    Console.WriteLine(first.Count + " " + second.Count + " " + Shop.Legs(new Dog()) + " " + Shop.Legs(new Animal { Name = "cat" }) + " " + Shop.Twice(shared, shared) + " " + Shop.Twice(new List<int>(), shared));
  }
}
`;

function project(t) {
  const major = Number(spawnSync('dotnet', ['--version'], { encoding: 'utf8' }).stdout?.split('.')[0]);
  if (!(major >= 8)) return;
  const target = fileURLToPath(new URL('../target', import.meta.url));
  mkdirSync(target, { recursive: true });
  const cwd = mkdtempSync(join(target, 'csharp-calls-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const framework = 'net' + major + '.0';
  writeFileSync(
    join(cwd, 'Program.csproj'),
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${framework}</TargetFramework><Nullable>enable</Nullable><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>`,
  );
  writeFileSync(
    join(cwd, 'NuGet.Config'),
    '<configuration><packageSources><clear /></packageSources></configuration>',
  );
  const output = join(cwd, 'output.jsonl');
  const input = join(cwd, 'input.jsonl');
  return (text, lines) => {
    writeFileSync(join(cwd, 'Program.cs'), text);
    rmSync(output, { force: true });
    if (lines) writeFileSync(input, lines.map((line) => JSON.stringify(line) + '\n').join(''));
    const options = {
      cwd,
      encoding: 'utf8',
      timeout: 300000,
      env: {
        ...process.env,
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
        DOTNET_NOLOGO: '1',
        FAST_ANYTHING_OUTPUT: output,
        FAST_ANYTHING_INPUT: input,
      },
    };
    const built = spawnSync(
      'dotnet',
      ['build', '-c', 'Release', '--disable-build-servers', '-warnaserror'],
      options,
    );
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const ran = spawnSync('dotnet', [join('bin', 'Release', framework, 'Program.dll')], options);
    const rows = existsSync(output)
      ? readFileSync(output, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      : [];
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, rows };
  };
}

test('records and replays an instance method with records, collections and private state', (t) => {
  const run = project(t);
  if (!run) return t.skip('no .NET SDK 8 or later');
  const bind = (name) => csharp.discover(PROGRAM, 'Program.cs').find((b) => b.name === name);
  const probe = (name, mode) => csharp.instrument(PROGRAM, 'Program.cs', bind(name), mode);
  const plain = run(PROGRAM);
  assert.equal(plain.stdout.trim(), '2 1 4 0 4 3');

  const recorded = run(probe('Audit', 'record'));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(recorded.stdout, plain.stdout);
  assert.equal(recorded.rows.length, 2);
  const [first, second] = recorded.rows;
  const orders = [
    { Id: 1, Customer: 'ada', Items: [1, 2], Price: '9.50', Level: 1, At: { X: 1.5, Y: 0.1 } },
    { Id: 2, Customer: 'bob', Items: [], Price: '1', Level: 0, At: null },
    { Id: 3, Customer: 'ada "q" ☃', Items: [7], Price: '0.25', Level: 1, At: null },
  ];
  assert.deepEqual(first.args, [{ orders, calls: 0 }, 1, ['nobody'], null]);
  assert.deepEqual(first.after[0], { orders, calls: 1 });
  assert.deepEqual(first.value, {
    Count: 2,
    ByCustomer: [
      ['ada', ['9007199254740994']],
      ['ada "q" ☃', ['9007199254740996']],
    ],
    Ids: [1, 3],
    Last: { Item1: 1, Item2: 'ada "q" ☃' },
    When: first.value.When,
    Mark: null,
  });
  assert.match(first.value.When, /^\d+$/);
  assert.deepEqual(second.args.slice(1), [1, ['ada'], 'x']);
  assert.equal(second.value.Mark, 'é');

  // The same inputs give the same answers, and a changed input a different one.
  const changed = structuredClone(first.args);
  changed[0].orders[1].Level = 1;
  changed[0].calls = 41;
  const replayed = run(probe('Audit', 'replay'), [first.args, second.args, changed]);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.deepEqual(replayed.rows[0], { value: first.value, after: first.after });
  assert.deepEqual(replayed.rows[1], { value: second.value, after: second.after });
  assert.equal(replayed.rows[2].value.Count, 3);
  assert.equal(replayed.rows[2].after[0].calls, 42);

  // Input that does not fit the declared types fails closed.
  for (const bad of [
    [{ orders }, 1, [], null],
    [{ orders, calls: 0, extra: 1 }, 1, [], null],
    [{ orders, calls: 1.5 }, 1, [], null],
    [{ orders, calls: 0 }, 1, [], 7],
    [{ orders: [{ ...orders[0], Price: 9.5 }], calls: 0 }, 1, [], null],
  ])
    assert.equal(run(probe('Audit', 'replay'), [bad]).status, 2, JSON.stringify(bad));

  // A value of another runtime type, or one list passed twice, is never recorded.
  const animals = run(probe('Legs', 'record'));
  assert.equal(animals.stdout, plain.stdout);
  assert.deepEqual(
    animals.rows.map((row) => [row.args, row.value]),
    [[[{ Name: 'cat' }], 0]],
  );
  const lists = run(probe('Twice', 'record'));
  assert.equal(lists.stdout, plain.stdout);
  assert.deepEqual(
    lists.rows.map(({ args, value, after }) => ({ args, value, after })),
    [{ args: [[], [5, 1]], value: 3, after: [[1], [5, 1]] }],
  );
});
