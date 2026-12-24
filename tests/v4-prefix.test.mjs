import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prefix } from '../dist/ts/prefix.js';
import { transform } from '../dist/ts/rewrites.js';
import { parseUnit } from '../dist/ts/syntax.js';

const matches = (source, file = 'feature.js') => {
  const unit = parseUnit(file, source);
  return unit.functions.flatMap((fn) => prefix(unit, fn));
};
const compile = (source, file) =>
  Function(
    '"use strict"; ' + (file.endsWith('.ts') ? stripTypeScriptTypes(source) : source) + '\nreturn select;',
  )();

// One edit, reachable through the public transformer and not applied twice.
function pair(source, file = 'feature.js') {
  const found = matches(source, file);
  assert.equal(found.length, 1, source);
  const [edit] = found;
  const target = { file, name: 'select', line: 1 };
  assert.equal(edit.rule.id, 'split-prefix');
  assert.equal(edit.rule.strategy, 'algorithm');
  assert.equal(transform(source, target, edit.rule)?.source, edit.source);
  assert.equal(transform(edit.source, target, edit.rule), undefined);
  return { edited: edit.source, original: compile(source, file), candidate: compile(edit.source, file) };
}

const outcome = (run, value) => {
  try {
    return { value: run(value) };
  } catch (error) {
    return { error: error.name, message: error.message };
  }
};

test('the only change is a limit guarded by the primitive string type', () => {
  const source = `function select(value) {
  // Keep the service name.
  return value /* receiver */.split('/' /* separator */)[0]; // tail
}`.replaceAll('\n', '\r\n');
  const { edited, original, candidate } = pair(source);
  assert.equal(
    edited,
    source
      .replace('return value', "return (typeof value === 'string' ? value.split('/', 1) : value")
      .replace(')[0]', '))[0]'),
  );
  assert.equal(candidate('api/v1'), original('api/v1'));
  const comma = pair("function select(value) { return value.split(',',)[0]; }");
  assert.equal(comma.candidate('a,b'), 'a');
});

test('multi-character, unicode and overlapping delimiters match the full split', () => {
  const delimiters = [
    '/',
    '::',
    'aa',
    ' -> ',
    '\r\n',
    '\0',
    "'",
    '"',
    '\\',
    '.',
    '|',
    'é',
    'e\u0301',
    '🕵🏽',
    '\ud83d',
    '\udd75',
    '東京',
  ];
  for (const d of delimiters) {
    const { original, candidate } = pair(
      `function select(value) { return value.split(${JSON.stringify(d)})[0]; }`,
    );
    for (const value of [
      '',
      d,
      d + d,
      'x',
      d + 'y',
      'x' + d,
      'x' + d + 'y' + d + 'z',
      'aaa',
      'aaaaa',
      '🕵🏽',
      'x'.repeat(5000) + d + 'y',
      ('token' + d).repeat(1000),
    ])
      assert.equal(candidate(value), original(value), JSON.stringify([d, value]));
  }
});

test('each supported idiom agrees on strings, non-strings, String objects and custom splits', () => {
  const sources = [
    "function select(value) { return value.split('/')[0]; }",
    "const select = (value) => value.split('/')[0] ?? 'none';",
    `function select(value) {
  const [first] = value.split('/');
  return first;
}`,
    `function select(value) {
  let [first = 'none'] = value.split('/');
  return first;
}`,
    `function select(value) {
  const parts = value.split('/');
  return parts[0] + ':' + parts[0];
}`,
    `function select(value) {
  return [value, value].map((line) => line.split('/')[0]);
}`,
    `function select(value) {
  const out = [];
  for (const line of [value]) out.push(line.split('/')[0].trim());
  return out;
}`,
  ];
  const values = [
    '',
    '/',
    'a',
    'a/b',
    '/a',
    'a/',
    ' a //b',
    '𝌆/é',
    '\ud800/\udc00',
    null,
    undefined,
    0,
    true,
    {},
    [],
    ['a/b'],
    new String('a/b'),
    new String(''),
    { split: 1 },
    { split: () => [] },
    { split: () => 'zq' },
  ];
  for (const source of sources) {
    const { original, candidate } = pair(source);
    for (const value of values)
      assert.deepEqual(outcome(candidate, value), outcome(original, value), source + String(value?.split));
  }
});

test('a custom split keeps its receiver, default limit and single lookup', () => {
  const { original, candidate } = pair("function select(value) { return value.split('/')[0]; }");
  const exercise = (run) => {
    const events = [];
    const value = {
      get split() {
        events.push('get');
        return function (separator, limit) {
          events.push([this === value, separator, limit, arguments.length]);
          return ['first', 'second'];
        };
      },
    };
    return { result: run(value), events };
  };
  assert.deepEqual(exercise(candidate), exercise(original));
  const broken = {
    get split() {
      throw new RangeError('unavailable');
    },
  };
  assert.deepEqual(outcome(candidate, broken), outcome(original, broken));
});

test('other delimiters, other reads and ambiguous receivers suppress the edit', () => {
  for (const body of [
    "return value.split('')[0];",
    'return value.split(/,/)[0];',
    'return value.split(sep)[0];',
    'return value.split(`,`)[0];',
    "return value.split((','))[0];",
    "return value.split(',', 2)[0];",
    "return value.split(',', 1)[0];",
    'return value.split()[0];',
    "return value.split(',')[1];",
    "return value.split(',')[i];",
    "return value.split(',')['0'];",
    "return value.split(',').length;",
    "return value.split(',');",
    "return value.split(',')?.[0];",
    "return value?.split(',')[0];",
    "return value['split'](',')[0];",
    "return value.line.split(',')[0];",
    "return read().split(',')[0];",
    "return this.split(',')[0];",
    "return outside.split(',')[0];",
    "const [, second] = value.split(','); return second;",
    "const [first, second] = value.split(','); return first + second;",
    "const [first, ...rest] = value.split(','); return rest;",
    "const [...all] = value.split(','); return all;",
    "const [{length}] = value.split(','); return length;",
    "let first; return ([first] = value.split(','));",
    "const parts = value.split(','); return parts[0] + parts[1];",
    "const parts = value.split(','); return [parts[0], parts];",
    "const parts = value.split(','); return parts.length;",
    "const parts = value.split(','); return { parts };",
    "let parts = value.split(','); parts = other; return parts[0];",
    "var parts = value.split(','); return parts[0];",
    "const parts = value.split(','); return eval('parts.length') + parts[0];",
    "value = value.trim(); return value.split(',')[0];",
    "const undefined = 5; return value.split(',')[0];",
    "with (other) { return value.split(',')[0]; }",
  ]) {
    const source = `function select(value, sep, i, read, other) { ${body} }`;
    assert.deepEqual(matches(source), [], body);
  }
  for (const patch of [
    'String.prototype.split = custom;',
    'String /* changed */ .prototype.split = custom;',
    'const {prototype: alias} = String; alias.split = custom;',
    "Object.getPrototypeOf('').split = custom;",
    "Object.defineProperty(String['prototype'], 'split', custom);",
    'String.prototype[Symbol.split] = custom;',
  ])
    assert.deepEqual(matches(patch + " function select(value) { return value.split(',')[0]; }"), [], patch);
});

test('a prefix transformation cannot continue a preceding statement', () => {
  const source = "function select(value) { read()\nvalue.split(',')[0] && write() }";
  assert.deepEqual(matches(source), []);
  assert.equal(transform(source, { file: 'feature.js', name: 'select', line: 1 }), undefined);
});

test('TypeScript receivers need static string evidence', () => {
  for (const source of [
    "function select(value) { return value.split(',')[0]; }",
    "function select(value: any) { return value.split(',')[0]; }",
    "function select(value: Path) { return value.split(',')[0]; }",
    "function select(value: String) { return value.split(',')[0]; }",
    "function select(value: string | Path) { return value.split(',')[0]; }",
    "function select<S extends string>(value: S) { return value.split(',')[0]; }",
    "function select(value: string) { return (value as string).split(',')[0]; }",
    "function select(value: string) { const copy = value; return copy.split(',')[0]; }",
    "function select(items: Path[]) { for (const item of items) return item.split(',')[0]; }",
    "function select(items: Path[]) { return items.map((item) => item.split(',')[0]); }",
    "function select(items: string[]) { return items.reduce((item) => item.split(',')[0]!, ''); }",
    "function select(items: string[]) { for (const item of items) var copy = make(); return copy.split(',')[0]; }",
  ])
    assert.deepEqual(matches(source, 'feature.ts'), [], source);
  const { original, candidate } = pair(
    "function select(value: string) { return value.split('::')[0]!; }",
    'feature.ts',
  );
  for (const value of ['', 'a::b', '::', null, new String('a::b'), 4])
    assert.deepEqual(outcome(candidate, value), outcome(original, value));
});

test('typed edits compile and leave inferred signatures unchanged', (context) => {
  const source = `export function direct(value: string) { return value.split('/')[0]; }
export function narrowed(value: string | null) { if (value === null) return; return value.split('/')[0]; }
export function optional(value?: string) { return value ? value.split('/')[0] : ''; }
export function pulled(value: string) { const [first] = value.split('::'); return first; }
export function kept(value: string) { const parts = value.split('/'); return parts[0]; }
export function looped(lines: readonly string[]) {
  const out = [];
  for (const line of lines) out.push(line.split(' ')[0]);
  return out;
}
export function mapped(text: string) { return text.split('\\n').map((line) => line.split(' ')[0]!); }
export function listed(lines: Array<string>) { return lines.map((line) => line.split(' ')[0]); }
`;
  let edited = source;
  for (;;) {
    const next = matches(edited, 'feature.ts')[0];
    if (!next) break;
    edited = next.source;
  }
  assert.equal(edited.match(/typeof \(\w+ as unknown\) === 'string'/g)?.length, 8);
  const directory = mkdtempSync(join(tmpdir(), 'fa-prefix-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'before.ts'), source);
  writeFileSync(join(directory, 'after.ts'), edited);
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  for (const indexed of ['true', 'false']) {
    const result = spawnSync(
      process.execPath,
      [
        tsc,
        '--ignoreConfig',
        '--target',
        'ES2022',
        '--strict',
        '--noUncheckedIndexedAccess',
        indexed,
        '--skipLibCheck',
        '--declaration',
        '--emitDeclarationOnly',
        '--rootDir',
        '.',
        '--outDir',
        'out-' + indexed,
        'before.ts',
        'after.ts',
      ],
      { cwd: directory, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(
      readFileSync(join(directory, 'out-' + indexed, 'after.d.ts'), 'utf8'),
      readFileSync(join(directory, 'out-' + indexed, 'before.d.ts'), 'utf8'),
    );
  }
});
