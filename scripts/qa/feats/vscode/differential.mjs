// Untimed differential test. Point it at two trusted, distinct VS Code project copies.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const roots = process.argv.slice(2);
assert.equal(roots.length, 2, 'Usage: node differential.mjs ORIGINAL_PROJECT CANDIDATE_PROJECT');
setPriority(0, constants.priority.PRIORITY_LOW);
process.env.TSX_DISABLE_CACHE = '1';
await import('tsx/esm');
const files = roots.map((root) => realpathSync(join(root, 'src/vs/base/common/filters.ts')));
assert.notEqual(...files, 'Provide independent source trees for separate module state.');
const [reference, candidate] = await Promise.all(
  files.map(async (file) => {
    const { fuzzyScore } = await import(pathToFileURL(file).href);
    assert.equal(typeof fuzzyScore, 'function');
    return fuzzyScore;
  }),
);
assert.notEqual(reference, candidate);

const seed = 0x5c0fe128;
let state = seed;
function draw(n) {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return Math.floor(((state >>> 0) / 2 ** 32) * n);
}
const pick = (items) => items[draw(items.length)];
const options = [undefined];
for (const firstMatchCanBeWeak of [false, true])
  for (const boostFullMatch of [false, true]) {
    options.push(Object.freeze({ firstMatchCanBeWeak, boostFullMatch }));
  }

const digest = createHash('sha256');
const groups = {};
const retained = [];
let calls = 0,
  hits = 0,
  offsetHits = 0;
function compare(group, pattern, word, p = 0, w = 0, mode) {
  const args = [pattern, pattern.toLowerCase(), p, word, word.toLowerCase(), w];
  for (const opt of mode === undefined ? options : [options[mode]]) {
    const input = opt ? [...args, opt] : args;
    const tally = (groups[group] ??= { calls: 0, hits: 0 });
    tally.calls++;
    calls++;
    try {
      const expected = reference(...input);
      const actual = candidate(...input);
      assert.deepStrictEqual(actual, expected);
      if (expected !== undefined) {
        hits++;
        tally.hits++;
        if (p || w) offsetHits++;
        if (group === 'history') retained.push({ id: calls, expected: [...expected], actual });
      }
      // Hash both the generated call stream and the complete ordered output, with null for misses.
      digest.update(JSON.stringify([group, input, expected]) + '\n');
    } catch (cause) {
      throw new Error('Divergence or exception in ' + JSON.stringify({ calls, group, seed, input }), {
        cause,
      });
    }
  }
}

function history() {
  // Scores and arrows reuse module-level scratch space. Interleave wide and narrow tables,
  // truncated matches, early misses and repeats, keeping previous returned arrays alive.
  for (const [pattern, word, p, w] of [
    ['a'.repeat(65), 'a'.repeat(128)],
    ['a', 'a'],
    ['aX', 'a'.repeat(129) + 'X'],
    ['_aba', 'XXabABaBAaba', 1, 2],
    ['b', 'x_b', 0, 1],
    ['ba'.repeat(64), 'BA'.repeat(64)],
    ['', ''],
    ['aa', 'a'.repeat(128)],
    ['z', '_z'],
    ['x'.repeat(129), 'x'.repeat(129), 127, 127],
    ['_aba', 'XXabABaBAaba', 1, 2],
  ])
    compare('history', pattern, word, p, w);
}
history();

// Exhaustive short strings include weak starts, uppercase transitions, gaps and tied alignments.
function* strings(alphabet, max, prefix = '') {
  yield prefix;
  if (prefix.length < max) for (const c of alphabet) yield* strings(alphabet, max, prefix + c);
}
for (const word of strings('aAb_', 5)) {
  for (const pattern of strings('ab', 3)) compare('short', pattern, word);
}
for (const word of strings('ab', 8)) {
  for (const pattern of strings('ab', 4)) compare('offsets', 'p' + pattern, 'w' + word, 1, 1);
}

for (const sep of [
  '_',
  '-',
  '.',
  ' ',
  '/',
  '\\',
  "'",
  '"',
  ':',
  '$',
  '<',
  '>',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '\t',
  '\n',
  '\0',
  '🙂',
  '\u00a0',
]) {
  for (const pattern of ['ab', 'aB', 'b', sep, sep + 'b', 'a' + sep + 'b', 'bb', 'abb']) {
    const word = 'a' + sep + 'b' + sep + sep + 'B' + sep + 'ab';
    compare('separators', pattern, word);
    compare('separators', '!' + pattern, word, 1, 1 + sep.length);
  }
}

// Include expansions under lowercasing, combining marks, lone surrogates, and starts inside pairs.
for (const text of [
  'İstanBul',
  'Σίσυφος',
  'SSßẞ',
  'e\u0301É',
  '文件夹',
  '가나다',
  '👩‍💻',
  '🤝🚀',
  '\ud800c\udfff',
  '\0A\0B',
  'a️b',
]) {
  for (let i = 0; i < text.length; i++)
    for (let j = i + 1; j <= text.length; j++) {
      const piece = text.slice(i, j);
      compare('unicode', piece, text);
      compare('unicode', piece.toUpperCase(), text.repeat(2), 0, i);
      compare('unicode', text, 'x' + text, i, 1 + i);
    }
}

for (const unit of ['a', 'aaB', 'ab', 'a_A-', '...', 'aBaAB', 'a-a/', 'xYz_']) {
  const repeated = unit.repeat(130);
  for (const n of [1, 2, 3, 7, 15, 31, 63, 64, 65, 125, 126, 127, 128, 129, 130, 255]) {
    const word = repeated.slice(0, n);
    for (const k of new Set([1, 2, Math.floor(n / 2), n - 1, n, n + 1])) {
      const pattern = repeated.slice(0, k);
      compare('runs', pattern, word);
      compare('runs', pattern.toUpperCase(), word, Math.min(1, k), 1);
    }
  }
}
for (const n of [0, 1, 2, 31, 63, 64, 125, 126, 127, 128, 129, 256]) {
  const text = 'x'.repeat(n);
  for (const tail of ['A', '𐐀', '🤝', 'ab']) {
    const word = text + tail;
    for (const start of new Set([0, Math.max(0, n - 1), n, n + 1, word.length])) {
      compare('cutoff', tail, word, 0, start);
      compare('cutoff', word, word, start, start);
      compare('cutoff', text + 'Z', word, start, 0);
    }
  }
}
history();

const letters = [
  'aab',
  'ab_AB.-',
  'aAaBb',
  'src/VS.fileType.ts',
  'xyzXYZ0123',
  'ΔδßA😀\u0301\ud800\u0000z',
];
const randomText = (n, alphabet) => Array.from({ length: n }, () => pick(alphabet)).join('');
for (let i = 0; i < 75000; i++) {
  const alphabet = pick(letters);
  const length = i % 9 ? draw(48) : 120 + draw(25);
  const word = randomText(length, alphabet);
  const w = i % 3 === 0 ? 0 : draw(length + 1);
  const mode = draw(options.length);
  let pattern;
  if (i % 10 === 0) pattern = word.slice(w);
  else if (i % 10 === 1) pattern = randomText(draw(18), alphabet);
  else {
    // Sample an ordered subsequence without replacement, sometimes changing case or a character.
    let left = Math.min(1 + draw(18), length - w);
    pattern = '';
    for (let j = w; j < length && left; j++)
      if (draw(length - j) < left) {
        pattern += word[j];
        left--;
      }
    if (i % 4 === 1) pattern = pattern.toUpperCase();
    if (i % 4 === 2 && pattern) {
      const pos = draw(pattern.length);
      pattern = pattern.slice(0, pos) + pick(alphabet) + pattern.slice(pos + 1);
    }
  }
  const prefix = i % 2 ? randomText(draw(6), alphabet) : '';
  compare('random', prefix + pattern, word, prefix.length, w, mode);
  if (i % 10000 === 9999) history();
}
history();
for (const { id, expected, actual } of retained)
  assert.deepStrictEqual(actual, expected, 'Changed result of call ' + id);
console.log(
  JSON.stringify({
    seed,
    calls,
    hits,
    misses: calls - hits,
    offsetHits,
    retained: retained.length,
    groups,
    sha256: digest.digest('hex'),
    sourceSha256: files.map((file) => createHash('sha256').update(readFileSync(file)).digest('hex')),
  }),
);
