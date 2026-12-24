import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recipe } from '../dist/recipes.js';
import { catalog, transform } from '../dist/ts/rewrites.js';
import { parseUnit } from '../dist/ts/syntax.js';

function scratch(context) {
  const parent = fileURLToPath(new URL('../target/astra-autofix/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'split-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const target = { file: 'select.js', line: 1, name: 'select' };
function pair(source, id = 'split-count', file = target.file) {
  const symbol = { ...target, file };
  const edit = transform(source, symbol);
  assert.equal(edit?.rule.id, id, source);
  assert.equal(edit.rule.strategy, 'algorithm');
  assert.equal(transform(source, symbol, edit.rule)?.source, edit.source);
  assert.equal(transform(edit.source, symbol), undefined);
  const compile = (text) =>
    Function(
      '"use strict"; ' + (file.endsWith('.ts') ? stripTypeScriptTypes(text) : text) + '\nreturn select;',
    )();
  return { before: compile(source), after: compile(edit.source), source: edit.source };
}

const operations = [
  ['length', 'split-count'],
  ['pop()', 'split-suffix'],
  ['at(-1)', 'split-suffix'],
];
const outcome = (fn, input) => {
  try {
    return { result: fn(input) };
  } catch (error) {
    return { error: error.name, message: error.message };
  }
};

test('counts and suffixes preserve empty fields, overlaps, CRLF and UTF-16 boundaries', () => {
  const words = [
    '',
    'a',
    'aa',
    'aaa',
    'aaaaa',
    'ababa',
    '🧭',
    '\ud83e',
    '\udded',
    'e\u0301',
    '\r\n',
    '東京',
  ];
  for (const delimiter of [
    '/',
    'a',
    'aa',
    'aba',
    '::',
    '\r\n',
    '\n',
    '🧭',
    '\ud83e',
    '\udded',
    'e\u0301',
    '\0',
    "'",
    '\\',
  ]) {
    for (const [op, id] of operations) {
      if (delimiter.length !== 1 && op !== 'length') continue;
      const { before, after } = pair(
        'const select = value => value.split(' + JSON.stringify(delimiter) + ').' + op,
        id,
      );
      for (const left of words) {
        for (const right of words) {
          for (const text of [left + right, left + delimiter + right, left + delimiter + delimiter + right])
            assert.equal(after(text), before(text), JSON.stringify({ op, delimiter, text }));
        }
      }
      for (const text of [
        delimiter.repeat(2048),
        'x'.repeat(65535),
        ('one' + delimiter).repeat(4096) + 'last',
      ])
        assert.equal(after(text), before(text));
    }
  }
});

test('the count edit preserves comments, line endings, scopes and the surrounding line policy', () => {
  const source = [
    'function select(input: string) {',
    '\tconst offset = 1, fields = 10;',
    '\tif (!input.length) return 0;',
    "\tlet total = input /* keep */.split('\\n' /* newline */).length;",
    "\tif (input.endsWith('\\n')) total--;",
    '\treturn [total, fields, offset];',
    '}',
  ].join('\r\n');
  const edit = pair(source, 'split-count', 'select.ts');
  assert.match(edit.source, /input \/\* keep \*\/\.split\('\\n' \/\* newline \*\/\)\.length/);
  assert.match(edit.source, /\r\n\t\tlet fields = 1;/);
  assert.doesNotMatch(edit.source, /(?<!\r)\n/);
  for (const text of ['', '\n', '\n\n', '\r\nhello', 'a\r\nb\n', 'foo\nbar'])
    assert.deepEqual(edit.after(text), edit.before(text));
  const local = pair(
    "function select(value) { const result = []; for (const value of ['x/', '/y', 'z']) result.push(value.split('/').pop()); return [value, result]; }",
    'split-suffix',
  );
  assert.deepEqual(local.after('outer'), local.before('outer'));
});

test('fallback preserves getters, receiver identity, arity, argument order, exceptions and sparse arrays', () => {
  for (const [op, id] of operations) {
    const { before, after } = pair("function select(value) { return value.split('/')." + op + '; }', id);
    for (const input of [
      null,
      undefined,
      0,
      true,
      1n,
      Symbol(),
      new String('x/y'),
      {},
      [],
      { split: 1 },
      { split: () => null },
      { split: () => ({}) },
      { split: () => 'xyz' },
      { split: () => [1, , ,] },
      {
        get split() {
          throw new RangeError('read');
        },
      },
      {
        split() {
          throw new Error('call');
        },
      },
    ])
      assert.deepEqual(outcome(after, input), outcome(before, input));
    function exercise(fn, fail) {
      const events = [];
      const tokens = new Proxy(
        {},
        {
          get(_, key) {
            events.push('field ' + key);
            if (fail) throw new RangeError('result');
            return key === 'length'
              ? 42
              : function (...args) {
                  events.push(['method', this === tokens, ...args]);
                  return 'custom';
                };
          },
        },
      );
      const value = new Proxy(
        {},
        {
          get(_, key) {
            events.push('receiver ' + key);
            return function (...args) {
              events.push(['split', this === value, ...args]);
              return tokens;
            };
          },
        },
      );
      return { result: outcome(fn, value), events };
    }
    for (const fail of [true, false]) assert.deepEqual(exercise(after, fail), exercise(before, fail));
  }
  const sparse = pair(
    "const select = values => values.map(value => value.split('/').at(-1))",
    'split-suffix',
  );
  const inputs = [, 'a/b', , 'c/', ,];
  assert.deepEqual(sparse.after(inputs), sparse.before(inputs));
});

test('skip dynamic scopes, escaping results, writes, custom builtins and ambiguous addresses', () => {
  for (const body of [
    "return value.split('').length;",
    "return value.split('').pop();",
    "return value.split('aa').at(-1);",
    "return value.split('🧭').pop();",
    "return value.split('/', 2).length;",
    'return value.split(separator).length;',
    'return value.split(/,/).length;',
    'return value.split(...args).length;',
    "return value?.split('/').length;",
    "return value.split('/')?.pop();",
    "return value.split('/').at(-2);",
    "return value.split('/').at(-1, sideEffect());",
    "return value.split('/').pop(sideEffect());",
    "return value.split('/')['length'];",
    "return value['split']('/').length;",
    "return value.text.split('/').length;",
    "return read().split('/').length;",
    "return globalText.split('/').length;",
    "value = normalize(value); return value.split('/').length;",
    "function write() { value = ''; } return value.split('/').pop();",
    "with (args) { return value.split('/').length; }",
    "eval(args); return value.split('/').pop();",
    "return value.split('/').length();",
    "return delete value.split('/').length;",
    "return value.split('/').length++;",
    "return value.split('/').length = 0;",
    "[value.split('/').length] = args;",
    "({ x: value.split('/').length } = args);",
    "const parts = value.split('/'); return [parts.length, parts];",
    "return [value.split('/').length, value.split(':').length];",
    "return [value.split('/').pop(), value.split(':').at(-1)];",
    "read()\nvalue.split('/').length && read()",
    "String.prototype.split = custom; return value.split('/').length;",
    "String /* changed */ .prototype.indexOf = custom; return value.split('/').length;",
    "const {prototype: alias} = Array; alias.pop = custom; return value.split('/').pop();",
    "const alias = String; alias['pro\\u0074otype'].slice = custom; return value.split('/').pop();",
    "String['pro' + 'totype'].slice = custom; return value.split('/').pop();",
    "Array['prototype'].at = custom; return value.split('/').at(-1);",
    "Object.prototype[Symbol.split] = custom; return value.split('/').length;",
    "Object.getPrototypeOf('').slice = custom; return value.split('/').pop();",
  ]) {
    const source = 'function select(value, separator, args) { ' + body + ' }';
    parseUnit(target.file, source);
    assert.equal(transform(source, target), undefined, body);
  }
  for (const type of ['any', 'String', 'Custom', 'string | Custom']) {
    const source = 'function select(value: ' + type + ") { return value.split('/').length; }";
    assert.equal(transform(source, { ...target, file: 'select.ts' }), undefined, source);
  }
});

test('the measured catalog exposes both rules and recipes reject stale lines', async (context) => {
  const dir = scratch(context);
  const source =
    "function select(value) {\n  const fields = value.split('/').length;\n  return [fields, value.split('/').pop()];\n}";
  const path = join(dir, target.file);
  writeFileSync(path, source);
  const hot = { symbol: target, known: true, calls: 10 };
  const cold = { ...hot, calls: 0 };
  const unknown = { ...hot, known: false };
  catalog({ hot: [hot, cold, unknown], issues: [] }, dir);
  assert.equal(cold.rewrites, undefined);
  assert.equal(unknown.rewrites, undefined);
  assert.deepEqual(
    hot.rewrites.map((r) => [r.id, r.line]),
    [
      ['split-count', 2],
      ['split-suffix', 3],
    ],
  );
  const attempt = { focus: target, choice: { kind: 'local', rewrite: hot.rewrites[1] } };
  assert.equal(await recipe(dir, attempt), true);
  assert.equal(readFileSync(path, 'utf8'), transform(source, target, hot.rewrites[1]).source);
  assert.equal(await recipe(dir, attempt), false);
  writeFileSync(path, '\n' + source);
  assert.equal(await recipe(dir, attempt), false);
  assert.equal(readFileSync(path, 'utf8'), '\n' + source);
});

test('typed edits preserve emitted declarations under strict checking', (context) => {
  const dir = scratch(context);
  const cases = [
    "export function select(text: string) { return text.split('\\n').length; }",
    "export function select(text?: string) { if (!text) return; return text.split('/').pop(); }",
    "export function select(text: string | null) { return text && text.split('.').at(-1); }",
    "export function select(items: readonly string[]) { return items.map(x => x.split('::').length - 1); }",
    "export function select(lines: string[]) { for (const line of lines) return line.split(' ').pop(); }",
  ];
  const compile = (items) => items.map((s, i) => s.replace('select(', 'select' + i + '(')).join('\n');
  const edited = cases.map((source) => {
    const result = transform(source, { ...target, file: 'select.ts' });
    assert.ok(result, source);
    return result.source;
  });
  writeFileSync(join(dir, 'before.ts'), compile(cases));
  writeFileSync(join(dir, 'after.ts'), compile(edited));
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      tsc,
      '--ignoreConfig',
      '--target',
      'ES2022',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--skipLibCheck',
      '--declaration',
      '--emitDeclarationOnly',
      '--rootDir',
      '.',
      '--outDir',
      'out',
      'before.ts',
      'after.ts',
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(
    readFileSync(join(dir, 'out/after.d.ts'), 'utf8'),
    readFileSync(join(dir, 'out/before.d.ts'), 'utf8'),
  );
});
