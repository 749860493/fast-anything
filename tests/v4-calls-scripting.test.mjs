import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { php } from '../dist/calls/php.js';
import { ruby } from '../dist/calls/ruby.js';
import { powershell } from '../dist/calls/powershell.js';
import { answers, records, suite, verifyBaseline } from '../dist/calls/evidence.js';

const runtimes = [
  {
    adapter: ruby,
    file: 'main.rb',
    argv: ['ruby'],
    check: ['-rjson', '-e', 'exit(Object.instance_method(:class).respond_to?(:bind_call) ? 0 : 1)'],
    example: { name: 'unique', stdout: '48034500', count: 10, result: 3100 },
    recursive: 'def sum_to n\n return 0 if n <= 0\n n + sum_to(n-1)\nend\nputs sum_to(4)',
    edit: `def work(values, n, label, flag)
  values[0] += n unless values.empty?
  [values, label, flag]
end
x = [4, 5]
work(x, -3, 'a', true)
puts x.first`,
    many: `def work(x); 9007199254740993; end
cycle = []
cycle << cycle
[cycle, proc { 1 }, Float::NAN, 1..2, Class.new.new, Hash.new(0), 'x' * 2097153, 9007199254740992].each { |x| work(x) }
20.times { |i| work(i) }
puts 'done'`,
  },
  {
    adapter: php,
    file: 'main.php',
    argv: ['php'],
    check: ['-r', 'exit(PHP_VERSION_ID >= 80100 && PHP_INT_SIZE >= 8 ? 0 : 1);'],
    example: { name: 'unique_ids', stdout: '100025', count: 16, result: 4001 },
    recursive: '<?php function sum_to(int $n): int {return $n <= 0 ? 0 : $n+sum_to($n-1);} echo sum_to(4);',
    edit: `<?php
declare(strict_types=1);
function work(array &$values, int $n, string $label, bool $flag): array {
    if ($values) $values[0] += $n;
    return [$values, $label, $flag];
}
$x=[4,5];
work($x, -3, 'a', true);
echo $x[0];`,
    many: `<?php
function work($x) { return 9007199254740993; }
$cycle=[];
$cycle[]=&$cycle;
foreach ([$cycle, fn() => 1, NAN, new ArrayObject([1]), fopen('php://memory', 'r'), str_repeat('x', 2097153), 9007199254740992] as $v) work($v);
for ($i=0; $i<20; $i++) work($i);
echo 'done';`,
  },
  {
    adapter: powershell,
    file: 'main.ps1',
    argv: ['pwsh', '-NoProfile', '-NonInteractive', '-File'],
    check: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'if ($PSVersionTable.PSVersion -lt [version]"7.2") {exit 1}',
    ],
    example: {
      name: 'Get-SquareSum',
      stdout: '333332833333500000',
      count: 1,
      result: '333332833333500000',
    },
    recursive:
      'function Get-Sum([int]$N) {if ($N -le 0) {return 0}; return $N + (Get-Sum ($N-1))}\nGet-Sum 4',
    edit: `Set-StrictMode -Version Latest
function Test-Edit {
    param([int[]]$Values, [int]$N, [string]$Label, [bool]$Flag)
    if ($Values.Length) { $Values[0] += $N }
    return ,@($Values, $Label, $Flag)
}
$x = [int[]]@(4,5)
$null = Test-Edit -Values $x -N -3 -Label 'a' -Flag $true
$x[0]`,
    many: `function Test-Many($x) { return 9007199254740993L }
$cycle=[object[]]::new(1)
$cycle[0]=$cycle
$null=Test-Many $cycle
$null=Test-Many @{ ([datetime]::Today) = 1 }
$null=Test-Many ([double]::NaN)
$null=Test-Many { 1 }
$null=Test-Many ([datetime]::Today)
$null=Test-Many ('x' * 2097153)
$null=Test-Many 9007199254740992L
for ($i=0;$i -lt 20;$i++) { $null=Test-Many $i }
'done'`,
  },
];

function instrument(runtime, source, mode, name) {
  const { adapter, file } = runtime;
  const found = adapter.discover(source, file).filter((b) => !name || b.name === name);
  assert.equal(found.length, 1);
  const binding = found[0];
  const code = adapter.instrument(source, file, binding, mode);
  assert.ok(code && code !== source);
  return { binding, code };
}

// Each run uses private paths. Both halves of a replay suite run in one
// process so the coordinator can observe order-dependent behavior.
function execute(t, runtime, source, payload, fail = false, name) {
  const root = mkdtempSync(join(tmpdir(), 'fa calls scripts '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const {
    file,
    argv: [command, ...argv],
  } = runtime;
  const { code, binding } = instrument(runtime, source, payload === undefined ? 'record' : 'replay', name);
  const input = join(root, 'input.jsonl'),
    output = join(root, 'output.jsonl');
  writeFileSync(join(root, file), code);
  if (payload !== undefined) writeFileSync(input, payload);
  const run = spawnSync(command, [...argv, file], {
    cwd: root,
    timeout: 30000,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, FAST_ANYTHING_INPUT: input, FAST_ANYTHING_OUTPUT: output },
  });
  assert.ifError(run.error);
  assert.equal(run.status, fail ? 86 : 0, run.stderr);
  assert.equal(run.stderr, '');
  if (payload !== undefined) assert.equal(run.stdout, '');
  const data = existsSync(output) ? readFileSync(output, 'utf8') : '';
  if (fail) assert.equal(data, '');
  return { binding, data, stdout: run.stdout.trim() };
}

test('discovery ignores comments, strings and local definitions and preserves CRLF signatures', () => {
  for (const [adapter, code, shape] of [
    [ruby, '# def fake(x)\ns = "def ghost(x)"\ndef work(a, b)\n  b\nend', ['json', 'json']],
    [
      php,
      '<?php /* function fake() {} */\n$s = "function ghost() {}";\nfunction work(array &$a, int $b): int {return $b;}',
      ['json', 'int'],
    ],
    [
      powershell,
      '<# function fake() {} #>\n$s = "function ghost() {}"\nfunction work([string[]]$a,[long]$b) { $b }',
      ['strings', 'int'],
    ],
  ]) {
    const source = code.replaceAll('\n', '\r\n');
    const [item, ...rest] = adapter.discover(source, 'app');
    assert.equal(item.name, 'work');
    assert.equal(item.line, 3);
    assert.deepEqual(rest, []);
    assert.deepEqual(item.parameters, shape);
    assert.equal(adapter.discover(source.replaceAll(',', ',  '), 'app')[0].signature, item.signature);
    const changed = adapter.instrument(source, 'app', item, 'replay');
    assert.doesNotMatch(changed, /(?<!\r)\n/);
    assert.equal(adapter.instrument(source, 'app', { ...item, name: 'other' }, 'record'), undefined);
    assert.equal(adapter.instrument(source, 'app', { ...item, line: 2 }, 'record'), undefined);
    assert.equal(adapter.instrument(changed, 'app', item, 'record'), undefined);
  }
});

test('unsupported scopes, shadowing, literal contents and signatures have no probe', () => {
  for (const [adapter, items] of [
    [
      ruby,
      [
        'module M\ndef work(x)\nx\nend\nend',
        'class C\nclass << self\ndef work(x)\nx\nend\nend\nend',
        'class C\ndef work(x)\nyield x\nend\nend',
        'class C\ndef work(x)\nsuper\nend\nend',
        'class C\ndef work(x)\nx\nrescue\nx\nend\nend',
        'class C\ndef initialize(x)\n@x = x\nend\nend',
        'class C\ndef work(x)\nx\nend\nend\nclass D\ndef work(x)\nx\nend\nend',
        'Class.new do\ndef work(x)\nx\nend\nend',
        'def work(x); x; end\ndef work(x=1); x; end',
        'def self.work(x); x; end\ndef work(x); x; end',
        's = <<~TEXT\ndef work(x); x; end\nTEXT',
        's = %q{def work(x); x; end}',
        's = / \ndef work(x); x; end\n/ ',
        'def work(x); x; ensure; x.clear; end',
        'def work(*args); args; end',
        'def work(key:); key; end',
        'def work(x); x; end\nalias work something',
        'def work(x)\n x',
      ],
    ],
    [
      php,
      [
        '<?php trait C { function work($x){ return $x; } }',
        '<?php interface C { function work($x); }',
        '<?php abstract class C { abstract function work($x); }',
        '<?php $c = new class { function work($x){ return $x; } };',
        '<?php class C { function __construct($x){} }',
        '<?php class C { function work(callable $x){} }',
        '<?php class C { function work($x){} } class D { function work($x){} }',
        '<?php function work($x){} function WORK(...$args){}',
        '<?php function work($x = 1){}',
        '<?php function &work(&$x){return $x;}',
        '<?php namespace C { function work($x){} }',
        '<?php namespace C; namespace D; function work($x){}',
        '<?php $s = <<<EOT\nfunction work($x){}\nEOT;',
        '<?php // ?>\nfunction work($x){}',
        '<?php function work($x){yield $x;}',
      ],
    ],
    [
      powershell,
      [
        'if ($true) { function work($x) {} }',
        'function work($x) {}\nfunction WORK([ref]$y) {}',
        'function work { param([ref]$x) }',
        'function work { [CmdletBinding()]param([string]$x) }',
        'function work { param($x) process { $x } }',
        'function work($x) {}\nSet-Alias work Get-Item',
        '$s = @"\nfunction work($x) {}\n"@',
        'Write-Output function fake($x) { }',
        'function work($x=2) {}',
      ],
    ],
  ])
    for (const source of items) assert.deepEqual(adapter.discover(source, 'app'), [], source);
});

const rubyShop = `require 'set'
Order = Struct.new(:id, :price, :tags)
module Store
  class Customer
    attr_reader :name
    def initialize(name, level)
      @name = name
      @level = level
    end
  end
  class Shop
    def initialize(orders)
      @orders = orders
      @calls = 0
    end

    def audit(wanted, skip, limits)
      @calls += 1
      return nil if limits[:max] < 0
      report = { count: 0, total: 0.0, by_id: {}, seen: Set.new }
      @orders.each do |order, customer|
        next if skip.include?(customer.name) || order.price < limits[:min]
        report[:count] += 1
        report[:total] += order.price
        report[:by_id][order.id] = customer
        @last = customer
        report[:seen] << wanted
      end
      limits[:max] = report[:count] if report[:count] > limits[:max]
      report
    end

    def calls; @calls; end
  end
end
ada = Store::Customer.new('Ada', :gold)
shop = Store::Shop.new([[Order.new(1, 9.5, ['a "q" ☃']), ada], [Order.new(2, 0.25, []), Store::Customer.new('Bo', :none)]])
limits = { min: 1.0, max: 0 }
first = shop.audit(:gold, Set.new(['Zed']), limits)
second = shop.audit(:gold, Set.new(['Ada']), { min: 0.0, max: 9 })
puts [first[:count], first[:total], second[:count], limits[:max], shop.audit(:x, Set.new, { min: 0, max: -1 }).inspect, shop.calls].join(' ')`;

test(
  'ruby · records and replays a method of a class with objects, structs, hashes, symbols, sets and floats',
  { skip: spawnSync('ruby', ['-rjson', '-e', '1']).status !== 0 && 'Requires Ruby' },
  (t) => {
    const runtime = runtimes[0];
    assert.deepEqual(
      ruby.discover(rubyShop, 'main.rb').map((b) => [b.name, b.signature, b.parameters.length]),
      [
        ['audit', 'Store::Shop#audit(wanted,skip,limits)', 4],
        ['calls', 'Store::Shop#calls()', 1],
      ],
    );
    const capture = execute(t, runtime, rubyShop, undefined, false, 'audit');
    assert.equal(capture.stdout, '1 9.5 1 1 nil 3');
    const rows = capture.data
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const sym = (v) => ({ __fa: 'sym', v });
    const hash = (...pairs) => ({ __fa: 'hash', pairs });
    const customer = (id, name, level) => ({
      __fa: 'obj',
      id,
      class: 'Store::Customer',
      vars: [
        ['@name', name],
        ['@level', sym(level)],
      ],
    });
    const order = (id, ...values) => ({ __fa: 'struct', id, class: 'Order', values });
    const orders = [
      [order(2, 1, 9.5, ['a "q" ☃']), customer(3, 'Ada', 'gold')],
      [order(4, 2, 0.25, []), customer(5, 'Bo', 'none')],
    ];
    const shop = (calls, last) => ({
      __fa: 'obj',
      id: 1,
      class: 'Store::Shop',
      vars: [
        ['@orders', orders],
        ['@calls', calls],
        ...(last ? [['@last', { __fa: 'ref', id: last }]] : []),
      ],
    });
    const limits = (min, max) => hash([sym('min'), min], [sym('max'), max]);
    const set = (...items) => ({ __fa: 'set', items });
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0].args, [shop(0), sym('gold'), set('Zed'), limits(1, 0)]);
    assert.deepEqual(rows[0].after, [shop(1, 3), sym('gold'), set('Zed'), limits(1, 1)]);
    // The next call starts with the customer the first one kept: one object, held twice.
    assert.deepEqual(rows[1].args[0], shop(1, 3));
    assert.deepEqual(
      rows[0].value,
      hash(
        [sym('count'), 1],
        [sym('total'), 9.5],
        [sym('by_id'), hash([1, customer(1, 'Ada', 'gold')])],
        [sym('seen'), set(sym('gold'))],
      ),
    );
    assert.equal(rows[2].value, null);
    const payload = rows.map((row) => JSON.stringify(row.args) + '\n').join('');
    const replay = execute(t, runtime, rubyShop, payload, false, 'audit')
      .data.trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      replay,
      rows.map(({ value, after }) => ({ after, value })),
    );
    // A receiver of another class, an unknown class and a repeated key fail closed.
    for (const bad of [
      [customer(1, 'Ada', 'gold'), sym('gold'), set(), limits(0, 0)],
      [shop(0, 9), sym('gold'), set(), limits(0, 0)],
      [{ ...shop(0), class: 'Store::Nope' }, sym('gold'), set(), limits(0, 0)],
      [shop(0), sym('gold'), set(), hash([sym('min'), 0], [sym('min'), 1])],
      [shop(0), { __fa: 'other' }, set(), limits(0, 0)],
    ])
      execute(t, runtime, rubyShop, JSON.stringify(bad) + '\n', true, 'audit');
  },
);

const phpShop = `<?php
declare(strict_types=1);
namespace Store\\Demo;

enum Level: string { case Gold = 'gold'; case None = 'none'; }

class Customer {
    public function __construct(public readonly string $name, private Level $level) {}
    public function level(): Level { return $this->level; }
}

class Base { private int $calls = 0; protected function hit(): int { return ++$this->calls; } }

final class Shop extends Base {
    /** @var array<int, array{0: array, 1: Customer}> */
    private array $orders;
    public ?Customer $last = null;

    public function __construct(array $orders) { $this->orders = $orders; }

    public function audit(Level $wanted, array $skip, array &$limits, float $rate): ?array {
        $this->hit();
        if ($limits['max'] < 0) return null;
        $report = ['count' => 0, 'total' => 0.0, 'byId' => []];
        foreach ($this->orders as [$order, $customer]) {
            if (isset($skip[$customer->name]) || $customer->level() !== $wanted || $order['price'] < $limits['min']) continue;
            $report['count']++;
            $report['total'] += $order['price'] * $rate;
            $report['byId'][$order['id']] = $customer;
            $this->last = $customer;
        }
        if ($report['count'] > $limits['max']) $limits['max'] = $report['count'];
        return $report;
    }

    public static function scale(array $prices, float $by): array {
        return array_map(fn($p) => $p * $by, $prices);
    }
}

$scaled = Shop::scale([1.5, 2], 2.0);
$ada = new Customer('Ada', Level::Gold);
$shop = new Shop([[['id' => 7, 'price' => 9.5, 'tags' => ['a "q" ☃']], $ada], [['id' => 8, 'price' => 0.25, 'tags' => []], new Customer('Bo', Level::None)]]);
$limits = ['min' => 1.0, 'max' => 0];
$first = $shop->audit(Level::Gold, ['Zed' => true], $limits, 2.0);
$other = ['min' => 0.0, 'max' => 9];
$second = $shop->audit(Level::None, [], $other, 1.0);
$bad = ['min' => 0, 'max' => -1];
echo $first['count'], ' ', $first['total'], ' ', $second['count'], ' ', $limits['max'], ' ', var_export($shop->audit(Level::Gold, [], $bad, 1.0), true), ' ', implode(',', $scaled);`;

test(
  'php · records and replays methods of a class with objects, enums, keyed arrays, floats and private state',
  {
    skip:
      spawnSync('php', ['-r', 'exit(PHP_VERSION_ID >= 80100 ? 0 : 1);']).status !== 0 &&
      'Requires PHP 8.1+',
  },
  (t) => {
    const runtime = runtimes[1];
    assert.deepEqual(
      php.discover(phpShop, 'main.php').map((b) => [b.name, b.signature, b.parameters.join()]),
      [
        ['level', 'Customer::level():level', 'json'],
        ['hit', 'Base::hit():int', 'json'],
        [
          'audit',
          'Shop::audit(Level$wanted,array$skip,array&$limits,float$rate):?array',
          'json,json,json,json,float',
        ],
        ['scale', 'Shop::scale(array$prices,float$by):array', 'json,float'],
      ],
    );
    const printed = '1 19 1 1 NULL 3,4';
    const capture = execute(t, runtime, phpShop, undefined, false, 'audit');
    assert.equal(capture.stdout, printed);
    const rows = capture.data
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const map = (...pairs) => ({ __fa: 'map', pairs });
    const level = (name) => ({ __fa: 'enum', class: 'Store\\Demo\\Level', case: name });
    const customer = (id, name, rank) => ({
      __fa: 'obj',
      id,
      class: 'Store\\Demo\\Customer',
      props: [
        ['Store\\Demo\\Customer', 'name', name],
        ['Store\\Demo\\Customer', 'level', level(rank)],
      ],
    });
    const orders = [
      [map(['id', 7], ['price', 9.5], ['tags', ['a "q" ☃']]), customer(2, 'Ada', 'Gold')],
      [map(['id', 8], ['price', 0.25], ['tags', []]), customer(3, 'Bo', 'None')],
    ];
    const shop = (calls, last) => ({
      __fa: 'obj',
      id: 1,
      class: 'Store\\Demo\\Shop',
      props: [
        ['Store\\Demo\\Shop', 'orders', orders],
        ['Store\\Demo\\Shop', 'last', last],
        ['Store\\Demo\\Base', 'calls', calls],
      ],
    });
    const limits = (min, max) => map(['min', min], ['max', max]);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0].args, [shop(0, null), level('Gold'), map(['Zed', true]), limits(1, 0), 2]);
    assert.deepEqual(rows[0].after, [
      shop(1, { __fa: 'ref', id: 2 }),
      level('Gold'),
      map(['Zed', true]),
      limits(1, 1),
      2,
    ]);
    assert.deepEqual(
      rows[0].value,
      map(['count', 1], ['total', 19], ['byId', map([7, customer(1, 'Ada', 'Gold')])]),
    );
    assert.equal(rows[2].value, null);
    // Whole numbers stay floats on the way back: strict types would refuse an int.
    assert.match(capture.data, /"price",9\.5\]|"min",1\.0\]/);
    const payload = capture.data
      .trim()
      .split('\n')
      .map((line) => line.slice(line.indexOf('[', 1), line.indexOf(',"after"')) + '\n')
      .join('');
    const replay = execute(t, runtime, phpShop, payload, false, 'audit')
      .data.trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      replay,
      rows.map(({ value, after }) => ({ after, value })),
    );
    // A receiver of another class, an unknown class, a repeated key and a wrong type fail closed.
    for (const bad of [
      [customer(1, 'Ada', 'Gold'), level('Gold'), [], limits(0, 0), 1],
      [shop(0, { __fa: 'ref', id: 9 }), level('Gold'), [], limits(0, 0), 1],
      [{ ...shop(0, null), class: 'Store\\Demo\\Nope' }, level('Gold'), [], limits(0, 0), 1],
      [shop(0, null), level('Gold'), [], map(['min', 0], ['min', 1]), 1],
      [shop(0, null), level('Silver'), [], limits(0, 0), 1],
      [shop(0, null), 'gold', [], limits(0, 0), 1],
      [shop(0, null), level('Gold'), [], limits(0, 0), 'x'],
      [shop('x', null), level('Gold'), [], limits(0, 0), 1],
    ])
      execute(t, runtime, phpShop, JSON.stringify(bad) + '\n', true, 'audit');
    // A static method has no receiver.
    const scale = execute(t, runtime, phpShop, undefined, false, 'scale');
    assert.equal(scale.stdout, printed);
    assert.deepEqual(JSON.parse(scale.data).args, [[1.5, 2], 2]);
    assert.deepEqual(JSON.parse(execute(t, runtime, phpShop, '[[1.5,4],0.5]\n', false, 'scale').data), {
      after: [[1.5, 4], 0.5],
      value: [0.75, 2],
    });
  },
);

const powershellShop = `Set-StrictMode -Version Latest
function Get-Report {
    param([object[]]$Orders, [hashtable]$Skip, [double]$Rate, $Limits)
    $report = [ordered]@{ count = 0; total = 0.0; byId = @{}; names = [System.Collections.Generic.List[string]]::new() }
    foreach ($order in $Orders) {
        if ($Skip.ContainsKey($order.customer) -or $order.price -lt $Limits.min) { continue }
        $report.count++
        $report.names.Add($order.customer)
        $report.total += $order.price * $Rate
        $report.byId[$order.id] = $order.customer
    }
    $Limits.max = $report.count
    return [pscustomobject]$report
}
$orders = @([pscustomobject]@{ id = 7; customer = 'Ada "q" ☃'; price = 9.5; tags = @('a') }, [pscustomobject]@{ id = 8; customer = 'Bo'; price = 2.0; tags = @() })
$limits = [pscustomobject]@{ min = 1.0; max = 0 }
$r = Get-Report -Orders $orders -Skip @{ Zed = $true } -Rate 2.0 -Limits $limits
'{0} {1} {2} {3}' -f $r.count, $r.total, $limits.max, $r.byId[8]`;

test(
  'powershell · records and replays hashtables, custom objects and doubles',
  {
    skip:
      spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']).status !== 0 &&
      'Requires PowerShell 7',
  },
  (t) => {
    const runtime = runtimes[2];
    const capture = execute(t, runtime, powershellShop);
    assert.equal(capture.stdout, '2 23 2 Bo');
    assert.deepEqual(capture.binding.parameters, ['json', 'json', 'json', 'json']);
    const float = (v) => ({ __fa: 'float', v });
    const obj = (...props) => ({ __fa: 'obj', props });
    const map = (ordered, ...pairs) => ({ __fa: 'map', ordered, pairs });
    const names = (...items) => ({ __fa: 'list', of: 'string', items });
    const orders = [
      obj(['id', 7], ['customer', 'Ada "q" ☃'], ['price', 9.5], ['tags', ['a']]),
      obj(['id', 8], ['customer', 'Bo'], ['price', float(2)], ['tags', []]),
    ];
    const args = (max) => [
      orders,
      map(false, ['Zed', true]),
      float(2),
      obj(['min', float(1)], ['max', max]),
    ];
    assert.deepEqual(JSON.parse(capture.data).args, args(0));
    const replay = (payload, fail) =>
      execute(t, runtime, powershellShop, JSON.stringify(payload) + '\n', fail).data;
    assert.deepEqual(JSON.parse(replay(args(0))), {
      after: args(2),
      value: obj(
        ['count', 2],
        ['total', float(23)],
        ['byId', map(false, [7, 'Ada "q" ☃'], [8, 'Bo'])],
        ['names', names('Ada "q" ☃', 'Bo')],
      ),
    });
    // Another rate and a skipped customer give another answer: the replay runs the function.
    const other = args(0);
    other[1] = map(false, ['Bo', true]);
    other[2] = 1.5;
    assert.deepEqual(
      JSON.parse(replay(other)).value,
      obj(
        ['count', 1],
        ['total', 14.25],
        ['byId', map(false, [7, 'Ada "q" ☃'])],
        ['names', names('Ada "q" ☃')],
      ),
    );
    // A repeated key, an unknown tag and a wrong type fail closed.
    for (const bad of [
      [orders, map(false, ['a', 1], ['a', 2]), 1.5, obj(['min', 0], ['max', 0])],
      [orders, { __fa: 'other' }, 1.5, obj(['min', 0], ['max', 0])],
      [orders, [], 1.5, obj(['min', 0], ['max', 0])],
      [orders, map(false), 'x', obj(['min', 0], ['max', 0])],
      [orders, map(false), 1.5, obj(['min', 0], ['min', 1])],
    ])
      replay(bad, true);
  },
);

for (const runtime of runtimes) {
  const { adapter, argv, check, file, example } = runtime;
  const language = adapter.languages[0];
  const available = spawnSync(argv[0], check, { timeout: 15000, windowsHide: true }).status === 0;
  const run = (title, body) =>
    test(
      language + ' · ' + title,
      { skip: available ? false : 'Requires a supported ' + language + ' runtime' },
      body,
    );

  run('the unmodified example keeps stdout and replays its recorded workload and generated cases', (t) => {
    const source = readFileSync(new URL('../examples/' + language + '/' + file, import.meta.url), 'utf8');
    const capture = execute(t, runtime, source);
    assert.equal(capture.stdout, example.stdout);
    assert.equal(capture.binding.name, example.name);
    const rows = records(capture.data, capture.binding);
    assert.equal(rows.length, example.count);
    const cases = suite(capture.binding, rows);
    assert.ok(cases.extra > 0);
    const replay = answers(execute(t, runtime, source, cases.payload).data, cases, true);
    verifyBaseline(rows, cases, replay);
    const first = replay[0].value;
    assert.equal(Array.isArray(first) ? first.length : first, example.result);
  });

  run('captures before mutation, preserves typed arrays and treats hostile strings as data', (t) => {
    const source = runtime.edit.replaceAll('\n', '\r\n');
    const capture = execute(t, runtime, source);
    assert.equal(capture.stdout, '1');
    const rows = records(capture.data, capture.binding);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].args, [[4, 5], -3, 'a', true]);
    if (adapter !== powershell) {
      assert.deepEqual(rows[0].after, [[1, 5], -3, 'a', true]);
      assert.deepEqual(rows[0].value, [[1, 5], 'a', true]);
      assert.ok(Number.isSafeInteger(rows[0].ns) && rows[0].ns >= 0);
    }
    const cases = [
      rows[0].args,
      [[], 0, '', false],
      [[-4], 1, '$(exit 1) #{exit 1} "\' \\\n\u0000 東京 🐈', true],
      [[0], -2, '2026-03-01T00:00:00Z', false],
    ];
    const payload = cases.map((x) => JSON.stringify(x)).join('\n') + '\n';
    const result = execute(t, runtime, source, payload)
      .data.trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      result,
      cases.map(([values, n, label, flag]) => {
        const after = values.length ? [values[0] + n, ...values.slice(1)] : [];
        return { value: [after, label, flag], after: [after, n, label, flag] };
      }),
    );
  });

  run('recursive calls execute the body without restarting the replay', (t) => {
    const result = execute(t, runtime, runtime.recursive, '[5]\n[-1]\n[0]\n[5]\n');
    const rows = result.data
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(rows, [
      { after: [5], value: 15 },
      { after: [-1], value: 0 },
      { after: [0], value: 0 },
      { after: [5], value: 15 },
    ]);
  });

  run(
    'skips unsupported calls, caps capture at 16, stringifies wide returns and refuses unsafe input',
    (t) => {
      const source = runtime.many;
      const capture = execute(t, runtime, source);
      assert.equal(capture.stdout, 'done');
      const rows = records(capture.data, capture.binding);
      assert.deepEqual(
        rows.map((row) => row.args),
        Array.from({ length: 16 }, (_, i) => [i]),
      );
      const out = execute(t, runtime, source, '[0]\n');
      assert.deepEqual(JSON.parse(out.data), { value: '9007199254740993', after: [0] });
      execute(t, runtime, source, '[9007199254740992]\n', true);
    },
  );
}
