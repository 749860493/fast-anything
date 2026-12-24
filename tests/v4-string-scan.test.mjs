import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { transform } from '../dist/ts/rewrites.js';
import { parseUnit } from '../dist/ts/syntax.js';
import { stringScan } from '../dist/ts/string-scan.js';

const forward = `function scan(needle, i, limit, text, j, stop, record = true) {
  const positions = [];
  while (i < limit && j < stop) {
    if (needle[i] === text[j]) {
      if (record) {
        // Preserve the original offsets.
        positions[i] = j;
      }
      i += 1;
    }
    j += 1;
  }
  return {i, j, positions};
}`;

const reverse = `function scan(needle: string, text: string, start: number, lower: number) {
  const positions: number[] = [];
  let i = needle.length - 1;
  let j = text.length - 1;
  while (j >= lower && i >= start) {
    if (text[j] === needle[i]) {
      positions[i] = j;
      --i;
    }
    j--;
  }
  return {i, j, positions};
}`.replaceAll('\n', '\r\n');

function pair(source, file = 'scan.js') {
  const target = { file, name: 'scan', line: 1 };
  const unit = parseUnit(file, source);
  const fn = unit.functions.find((f) => f.name === 'scan');
  const suggestions = stringScan(unit, fn);
  assert.equal(suggestions.length, 1);
  const [edit] = suggestions;
  assert.equal(edit.rule.id, 'string-scan');
  assert.equal(transform(source, target, edit.rule)?.source, edit.source);
  assert.equal(transform(edit.source, target, edit.rule), undefined);
  const run = (text) =>
    Function(
      '"use strict"; ' + (file.endsWith('.ts') ? stripTypeScriptTypes(text) : text) + '\nreturn scan;',
    )();
  return { edited: edit.source, original: run(source), candidate: run(edit.source) };
}

test('a forward scan skips misses and retains the original match block and final cursor', () => {
  const { edited, original, candidate } = pair(forward);
  const match = forward.slice(forward.indexOf('if (needle'), forward.indexOf('\n    j +='));
  assert.ok(edited.includes(match));
  assert.match(edited, /text\.indexOf\(needle\[i\], j \+ 1\)/);
  assert.match(edited, /stop === text\.length/);
  const words = [
    '',
    'a',
    '\0',
    '𝌆',
    '\ud800',
    '\udc00',
    '🕵🏽',
    '123a456',
    'é',
    'e\u0301',
    'a'.repeat(4096) + 'z',
    '東京',
  ];
  for (const text of words)
    for (const needle of ['', 'a', 'z', '🕵🏽', '\0', '\ud800', '\udc00', '東京', 'aa', 'az', 'é', '12346']) {
      for (const args of [
        [needle, 0, needle.length, text, 0, text.length],
        [needle, 0, needle.length, text, 0, text.length, false],
        [needle, -0, needle.length, text, -0, text.length],
        [needle, 0, needle.length, text, 1, text.length],
        [needle, 1, needle.length, text, 2, text.length],
        [needle, 0, needle.length + 1, text, 0, text.length + 1],
        [needle, -1, needle.length, text, -1, text.length],
        [needle, 0.5, needle.length, text, 0.5, text.length],
        [needle, 0, needle.length, text, 0, Math.min(3, text.length)],
      ])
        assert.deepEqual(candidate(...args), original(...args));
    }
});

test('reverse scans include index zero and preserve typed syntax, CRLF and short windows', () => {
  const { edited, original, candidate } = pair(reverse, 'scan.ts');
  assert.match(edited, /text\.lastIndexOf\(needle\[i\]!, j - 1\)/);
  assert.doesNotMatch(edited, /(?<!\r)\n/);
  const cases = ['', 'a', 'b', 'aa', 'aba', '𝌆', '\ud834', '\udf06', '🏔️', 'é', 'abc'.repeat(128)];
  for (const word of cases)
    for (const query of cases.slice(0, 10))
      for (const [start, lower] of [
        [0, 0],
        [1, 0],
        [0, 2],
        [0.2, 0],
        [0, 0.5],
        [-1, -1],
      ]) {
        const args = [query, word, start, lower];
        assert.deepEqual(candidate(...args), original(...args));
      }
});

test('object receivers, coercions and custom indexed reads keep the original execution order', () => {
  const { original, candidate } = pair(forward);
  function exercise(run) {
    const events = [];
    const wrap = (name, obj) =>
      new Proxy(obj, {
        get(target, key) {
          events.push(name + String(key));
          return target[key];
        },
      });
    const a = wrap('a', ['b', 'c']),
      b = wrap('b', new String('abcdef'));
    const limit = {
      valueOf() {
        events.push('limit');
        return 2;
      },
    };
    const result = run(a, 0, limit, b, 0, 6);
    return { result, events };
  }
  assert.deepEqual(exercise(candidate), exercise(original));
  assert.deepEqual(candidate('ab', 0, 2, null, 0, 0), original('ab', 0, 2, null, 0, 0));
  assert.deepEqual(candidate('b', 0, 1, ['a', 'b'], 0, 2), original('b', 0, 1, ['a', 'b'], 0, 2));
  assert.throws(() => candidate('a', 0, 1, null, 0, 2), TypeError);
});

test('direct lengths and literal zero bounds work without introducing name collisions', () => {
  const simple = `function scan(a,b) {
    const canSearch='kept',matchIndex='also kept';
    let i=0, j=0;
    while(i<a.length && j<b.length) {
      if(a[i]===b[j]) {++i;}
      ++j;
    }
    return [i,j,canSearch,matchIndex];
  }`;
  const f = pair(simple);
  assert.match(f.edited, /const canSearch1/);
  assert.match(f.edited, /const matchIndex1/);
  assert.deepEqual(f.candidate('ab', 'a123b'), f.original('ab', 'a123b'));
  const r = pair(reverse.replace('j >= lower && i >= start', 'j >= 0 && i >= 0'), 'scan.ts');
  assert.deepEqual(r.candidate('ab', 'xaxxxb'), r.original('ab', 'xaxxxb'));
});

test('extra work, ambiguous mutations, unsupported windows and shadowed globals suppress the edit', () => {
  for (const [needle, replacement] of [
    ['needle[i] === text[j]', 'needle[i] == text[j]'],
    ['needle[i] === text[j]', 'needle[i] === text[j+1]'],
    ['needle[i] === text[j]', 'needle[i] === needle[j]'],
    ['needle[i] === text[j]', 'needle[i] === text[i]'],
    ['i < limit', 'i <= limit'],
    ['i < limit', 'i < text.length'],
    ['i < limit', 'i < getLimit()'],
    ['j < stop', 'i < stop'],
    ['&&', '||'],
    ['j += 1;', 'j += 2;'],
    ['j += 1;', 'j--;'],
    ['i += 1;', 'i += amount;'],
    ['j += 1;', 'log(j); j++;'],
    ['positions[i] = j;', 'positions[i] = f(j);'],
    ['positions[i] = j;', 'output.push(j);'],
    ['i += 1;', 'i++; continue;'],
    ['j += 1;', 'else { report(); } j += 1;'],
    ['const positions', 'const Number = custom; const positions'],
    ['const positions', 'const mutate = () => { j=5 }; const positions'],
    ['const positions', 'const mutate = () => { limit=0 }; const positions'],
    ['const positions', 'const mutate = () => { text=""; }; const positions'],
    ['const positions', 'eval(code); const positions'],
    ['const positions', 'expose(arguments); const positions'],
    ['const positions', 'const positionsRead = String.prototype.indexOf; const positions'],
    ['needle, i,', 'needle: number[], i,'],
    ['function scan', 'Number.isInteger = custom; function scan'],
    ['function scan', 'String.prototype.indexOf = custom; function scan'],
    ['function scan', 'String["prototype"].lastIndexOf = custom; function scan'],
  ]) {
    const source = forward.replace(needle, replacement);
    assert.notEqual(source, forward);
    const unit = parseUnit('scan.ts', source);
    assert.deepEqual(
      stringScan(
        unit,
        unit.functions.find((fn) => fn.name === 'scan'),
      ),
      [],
      replacement,
    );
  }
});

test('matched writes preserve order, negative zero and setter exceptions', () => {
  const { original, candidate } = pair(
    forward.replace('record = true', 'positions, record = true').replace('const positions = [];', ''),
  );
  const invoke = (run) => {
    const seen = [];
    const sink = new Proxy(
      {},
      {
        set(target, key, value) {
          seen.push([key, value]);
          if (key === '2') throw new Error('stop here');
          return true;
        },
      },
    );
    assert.throws(() => run('abc', 0, 3, 'a12345bc', -0, 8, sink), /stop here/);
    return seen;
  };
  assert.deepEqual(invoke(candidate), invoke(original));
});
