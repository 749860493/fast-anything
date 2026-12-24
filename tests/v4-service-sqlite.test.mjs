import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { serviceRewrites, rewriteService } from '../dist/service/sqlite.js';

const source = [
  "import { DatabaseSync as Memory } from 'node:sqlite';",
  'export function prices(keys: number[]) {',
  "  const store = new Memory(':memory:');",
  "  store.exec('CREATE TABLE price_book (item INTEGER PRIMARY KEY, client INTEGER NOT NULL, cost INT);');",
  "  store.exec('INSERT INTO price_book VALUES (1, 123, 42), (2, 123, 99)');",
  "  const get = store.prepare('SELECT SUM(cost) AS owed FROM price_book WHERE client = ?');",
  '  const result = keys.map(key => get.get(key));',
  '  store.close();',
  '  return result;',
  '}',
].join('\r\n');

test('an aliased node:sqlite import and a repeated typed read get a small, reversible source insertion', () => {
  const rules = serviceRewrites(source);
  assert.equal(rules.length, 1);
  const [rule] = rules;
  assert.equal(rule.strategy, 'sqlite-index');
  assert.equal(rule.line, 6);
  assert.doesNotMatch(JSON.stringify(rule), /price_book|client|SUM\(|SELECT|123/);
  const rewritten = rewriteService(source, rule);
  const index = "  store.exec('CREATE INDEX fa_idx_price_book_client ON price_book(client)');\r\n";
  assert.equal(rewritten, source.replace('  const get', index + '  const get'));
  assert.deepEqual(serviceRewrites(rewritten), []);
  assert.equal(rewriteService(rewritten, rule), undefined);
  assert.equal(rewriteService(source, { ...rule, line: 42 }), undefined);
  assert.equal(rewriteService(source, { ...rule, strategy: 'other' }), undefined);

  const loop = source.replace(
    'keys.map(key => get.get(key));',
    '[]; for (const key of keys) result.push(get.get(key));',
  );
  assert.equal(serviceRewrites(loop).length, 1);
  const twice = source.replace('keys.map(key => get.get(key))', '[get.get(2), get.get(7)]');
  assert.equal(serviceRewrites(twice).length, 1);
});

test('the order reports example is recognized from its static schema and shared lookup column', () => {
  const example = readFileSync('examples/v4-service/orders.mjs', 'utf8');
  const [rule] = serviceRewrites(example);
  assert.equal(rule.id, 'sqlite-index');
  const edit = rewriteService(example, rule);
  assert.match(edit, /CREATE INDEX fa_idx_orders_customer ON orders\(customer\)/);
  assert.ok(edit.indexOf('INSERT INTO') < edit.indexOf('CREATE INDEX'));
  assert.ok(edit.indexOf('CREATE INDEX') < edit.indexOf('db.prepare'));
  assert.deepEqual(serviceRewrites(example.replace('customer = ? AND day', 'state = ? AND day')), []);
  assert.deepEqual(serviceRewrites(example.replace(".join('\\n')", '.join(separator)')), []);
});

test('SQLite discovery declines file handles, escaping bindings, dynamic schemas and ambiguous statements', () => {
  const [rule] = serviceRewrites(source);
  const replacements = [
    ["'node:sqlite'", "'./sqlite.js'"],
    ['import {', 'import type {'],
    ['keys: number[]', 'keys: number[], Memory: any'],
    ["':memory:'", "'orders.sqlite'"],
    ["':memory:'", "process.env.DATABASE ?? ':memory:'"],
    ["':memory:'", "':memory:', options"],
    ['const store', 'let store'],
    ['const store', 'Memory.prototype.exec = run; const store'],
    ['const store', "const other = new Memory('disk.sqlite'); const store"],
    ['store.close();', 'return store;'],
    ['store.close();', 'const alias = store; alias.exec(otherSql);'],
    ['store.close();', 'migrate(store);'],
    ['store.close();', 'eval(source);'],
    ['store.close();', 'return get;'],
    ['store.close();', "store.exec('CREATE INDEX extra ON price_book(client)');"],
    ['store.exec(', 'if (seed) store.exec('],
    ['store.exec(', 'store.exec(dynamic); store.exec('],
    ['store.exec(', 'store.exec("ATTACH \'disk.db\' AS archive"); store.exec('],
    [
      'store.exec(',
      "store.exec('CREATE TRIGGER tx AFTER INSERT ON price_book BEGIN SELECT 1; END;'); store.exec(",
    ],
    ['store.exec(', "store.exec('CREATE INDEX idx ON price_book(client)'); store.exec("],
    ['store.exec(', 'store.exec(`CREATE TABLE ${table} (id INTEGER)`); store.exec('],
    [
      "'INSERT INTO price_book VALUES (1, 123, 42), (2, 123, 99)'",
      '`INSERT INTO price_book VALUES (1, 123, 42);`',
    ],
    [
      "'INSERT INTO price_book VALUES (1, 123, 42), (2, 123, 99)'",
      "'INSERT INTO price_book VALUES ' + values",
    ],
    ['client INTEGER NOT NULL', 'client INTEGER UNIQUE'],
    ['item INTEGER PRIMARY KEY', 'item TEXT PRIMARY KEY'],
    ['item INTEGER PRIMARY KEY', 'item INT PRIMARY KEY'],
    ['client INTEGER NOT NULL', 'client INTEGER, client INTEGER'],
    ['client INTEGER NOT NULL', 'client INTEGER COLLATE NOCASE'],
    ['CREATE TABLE', '/* CREATE TABLE */ CREATE TABLE'],
    ['CREATE TABLE', '-- CREATE TABLE'],
    ['client = ?', 'item = ?'],
    ['client = ?', 'client = ?1'],
    ['client = ?', 'client = :id'],
    ['client = ?', 'client = ? AND cost = ?'],
    ['client = ?', 'client = ? OR cost = ?'],
    ['client = ?', 'client = ?; SELECT 1;'],
    ['client = ?', 'client = ? /* ignored */'],
    ['client = ?', 'client = ? -- ignored'],
    ['client = ?', 'client = ? GROUP BY item'],
    ['client = ?', 'client = ? GROUP BY item HAVING sum(cost) > 0'],
    ['SUM(cost) AS owed', 'SUM(cost) AS client'],
    ['SUM(cost) AS owed', 'random()'],
    ['FROM price_book', 'FROM price_book JOIN other ON other.id = item'],
    ['FROM price_book', 'FROM archive.price_book'],
    ['FROM price_book', 'FROM unrelated'],
    ['FROM price_book', 'FROM (SELECT * FROM price_book)'],
    ['get.get(key)', 'get.get(...key)'],
    ['get.get(key)', 'get.get(key, 1)'],
    ['keys.map(key => get.get(key))', 'get.get(2)'],
    ['keys.map(key => get.get(key))', 'keys.map(get => get.get(3))'],
    ['const get', 'const invalid = ; const get'],
  ];
  for (const [needle, replacement] of replacements) {
    const changed = source.replace(needle, replacement);
    assert.notEqual(changed, source, needle);
    assert.deepEqual(serviceRewrites(changed), [], replacement);
    assert.equal(rewriteService(changed, rule), undefined, replacement);
  }
});
