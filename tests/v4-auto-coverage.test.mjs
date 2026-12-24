import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recipe } from '../dist/recipes.js';
import { catalog, transform } from '../dist/ts/rewrites.js';

const symbol = { file: 'expand.js', line: 3, name: 'expand' };
const source = `const words = /(\\w)\\1*|./g;
const tokens = /X+x+|X+|x+|''|'(''|[^'])+('|$)|./g;
function expand(text, replace) {
  return text.match(tokens)
    .map(token => {
      const head = token[0];
      if (head === 'X' || head === 'x') return replace(token);
      return token;
    }).join('').match(words);
}`;

function pair(original, target = symbol) {
  const result = transform(original, target);
  assert.equal(result?.rule.id, 'token-pass');
  assert.equal(result.rule.strategy, 'algorithm');
  assert.equal(transform(original, target, result.rule).source, result.source);
  assert.equal(transform(result.source, target), undefined);
  const compile = (code) =>
    Function(
      '"use strict"; ' +
        (target.file.endsWith('.ts') ? stripTypeScriptTypes(code) : code) +
        '\nreturn expand;',
    )();
  return [compile(original), compile(result.source)];
}

function run(fn, input) {
  const calls = [];
  /seed/.exec('seed');
  try {
    const result = fn(input, (part) => {
      calls.push(part);
      if (part === 'xxx') throw new RangeError('three x');
      return part + '!';
    });
    return { result, calls, last: RegExp.lastMatch, capture: RegExp.$1 };
  } catch (e) {
    return { error: e.name, message: e.message, calls, last: RegExp.lastMatch };
  }
}

test('token mapping preserves UTF-16, line endings, exceptions, callback order and final match state', () => {
  const [before, after] = pair(source);
  const pieces = [
    '',
    'abc',
    'aa',
    'X',
    'x',
    'xxx',
    "''",
    "'x'",
    "'XX",
    '\n',
    '\r',
    '\u2028',
    '\u2029',
    '\0',
    ' ',
    '🧭',
    '\ud800',
    '\udc00',
    'e\u0301',
    '東京',
  ];
  for (const a of pieces)
    for (const b of pieces) assert.deepEqual(run(after, a + b), run(before, a + b), JSON.stringify(a + b));
  assert.deepEqual(run(after, 'abc'.repeat(4096)), run(before, 'abc'.repeat(4096)));
});

test('a custom receiver can retain and alter either matcher without changing subsequent results', () => {
  for (const choose of ['tokens', 'words']) {
    for (const alter of [
      (pattern) => {
        pattern.lastIndex = 42;
      },
      (pattern) => {
        pattern.lastIndex = -0;
      },
      (pattern) => {
        Object.freeze(pattern);
      },
      (pattern) => {
        pattern[Symbol.match] = () => ['x'];
      },
      (pattern) => {
        Object.defineProperty(pattern, 'source', {
          get() {
            throw Error('unexpected read');
          },
        });
      },
      (pattern) => {
        Object.setPrototypeOf(pattern, {
          [Symbol.match]() {
            return ['X'];
          },
        });
      },
      (pattern) => {
        pattern.compile('X', 'g');
      },
    ]) {
      const [before, after] = pair(source);
      const probe = (fn) => {
        const kept = {};
        const receiver = {
          match(pattern) {
            assert.equal(this, receiver);
            assert.equal(arguments.length, 1);
            kept.tokens = pattern;
            return {
              map() {
                return {
                  join() {
                    return {
                      match(re) {
                        kept.words = re;
                        return 'ok';
                      },
                    };
                  },
                };
              },
            };
          },
        };
        assert.equal(fn(receiver), 'ok');
        alter(kept[choose]);
        const result = run(fn, 'ordinary');
        return { result, index: kept[choose].lastIndex };
      };
      assert.deepEqual(probe(after), probe(before));
    }
  }
});

test('direct literals and special character tests work with a typed receiver and CRLF', () => {
  const original = source
    .slice(source.indexOf('function expand'))
    .replace('text, replace', 'text: string, replace: (key: string) => string')
    .replace('match(tokens)', 'match(/Z+|./g)! /* keep */')
    .replace('match(words)', 'match(/./g)')
    .replace("'X'", "']'")
    .replace("'x'", "'-'")
    .replaceAll('\n', '\r\n');
  const target = { ...symbol, file: 'expand.ts', line: 1 };
  const [before, after] = pair(original, target);
  const edited = transform(original, target).source;
  assert.match(edited, /\/\* keep \*\//);
  assert.doesNotMatch(edited, /(?<!\r)\n/);
  for (const text of ['A', 'ZZ', 'A-B', ']', '[]', '--', '']) {
    assert.deepEqual(run(after, text), run(before, text));
  }
});

test('unsafe tokenizers, observable customizations, ambiguous expressions and nonidentity mappers stay intact', () => {
  const pattern = source.slice(source.indexOf('/X+'), source.indexOf('/g;', source.indexOf('/X+')) + 2);
  for (const other of [
    '/Z+/g',
    '/Z+|./',
    '/Z+|./gi',
    '/Z?|./g',
    '/Z*|./g',
    '/Z{0,3}|./g',
    '/|./g',
    '/X+||./g',
    '/(X+|.)?/g',
    '/X+\\|./g',
    '/X+[|.]|(?=Z)|./g',
    '/Z+|X+|$|./g',
    '/X+[\\]|.]|Z*|./g',
  ])
    assert.equal(transform(source.replace(pattern, other), symbol), undefined, other);
  for (const changed of [
    source.replace('const tokens', 'let tokens'),
    source.replace("join('')", "join(',')"),
    source.replace('token =>', 'async token =>'),
    source.replace('token =>', '(token = replace(0)) =>'),
    source.replace('token[0]', 'token[1]'),
    source.replace('head ===', 'head =='),
    source.replace("head === 'x'", 'replace(head)'),
    source.replace('return token;', 'return token.trim();'),
    source.replace('return token;', 'replace(token); return token;'),
    source.replace('return token;', 'else return replace(token); return token;'),
    source.replace('return text', 'eval("tokens"); return text'),
    source.replace('match(words)', 'match(/X+/g)'),
    source.replace('match(words)', 'match(/X\\|./g)'),
    source.replace('.match(words)', ''),
    source.replace('return text.match', 'text.match'),
    source.replace('return text', 'const Object = {}; return text'),
    source.replace('return text', 'text = replace(text); return text'),
    source.replace('return text', 'return other'),
    source + '\nString.prototype.match = custom;',
    source + '\nReflect.ownKeys = custom;',
    source + '\nObject.is = custom;',
    source + '\ntokens.exec = custom;',
    source + '\nwords[Symbol.match] = custom;',
  ])
    assert.equal(transform(changed, symbol), undefined, changed);
});

test('catalogued token passes re-resolve by line and fail closed after a source change', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fa-token-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, symbol.file);
  writeFileSync(path, source);
  const hot = { symbol, self: 1, known: true };
  catalog({ hot: [hot], issues: [] }, dir);
  const [rewrite] = hot.rewrites;
  assert.equal(rewrite.id, 'token-pass');
  const trial = { focus: symbol, choice: { kind: 'local', rewrite } };
  assert.ok(await recipe(dir, trial));
  assert.equal(readFileSync(path, 'utf8'), transform(source, symbol).source);
  for (const stale of ['\n' + source, source.replace('token[0]', 'token[1]')]) {
    writeFileSync(path, stale);
    assert.equal(await recipe(dir, trial), false);
    assert.equal(readFileSync(path, 'utf8'), stale);
  }
});

test('shared regex guards respect legacy targets and inherited TypeScript libraries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'v4 config '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'expand.js'), source);
  const tsconfig = join(dir, 'tsconfig.json');
  writeFileSync(join(dir, 'base.json'), JSON.stringify({ compilerOptions: { target: 'es5' } }));
  writeFileSync(tsconfig, JSON.stringify({ extends: './base.json' }));
  const rule = transform(source, symbol).rule;
  assert.equal(transform(source, symbol, rule, dir), undefined);
  assert.equal(await recipe(dir, { choice: { kind: 'local', rewrite: rule }, focus: symbol }), false);
  assert.equal(readFileSync(join(dir, 'expand.js'), 'utf8'), source);
  writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { lib: ['DOM', 'ES5'] } }));
  assert.equal(transform(source, symbol, rule, dir), undefined);
  writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'ES2021', lib: ['ES2021'] } }));
  assert.equal(transform(source, symbol, rule, dir)?.rule.id, 'token-pass');
});
