// Compare ordinary and adversarial CSS fragments in two Vue shared checkouts.
import { strict as assert } from 'node:assert';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const [base, trial, mode = 'production'] = process.argv.slice(2);
if (!base || !trial) throw Error('Provide baseline and trial checkouts.');
globalThis.__DEV__ = mode === 'development';
const load = async (path) =>
  (await import(pathToFileURL(join(resolve(path), 'packages/shared/src/normalizeProp.ts')).href))
    .parseStringStyle;
const original = await load(base),
  edited = await load(trial);
let state = 44217;
const next = (n) => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state % n;
};
const parts = [
  'a',
  '-b',
  ' ',
  ':',
  ';',
  ';;',
  ')',
  '(',
  '/*',
  '*/',
  '/* x; */',
  '\r\n',
  '\t',
  '__proto__',
  'constructor',
  'url(data:x;y)',
  '3',
  '%',
  '京',
  '🙂',
  '\0',
  '\ud800',
  '!important',
  'var(--x)',
  '{',
  '}',
  '-0',
  ':\n',
  'color',
  'color:',
  '"x;y"',
];
const source = [
  '',
  ' ',
  ':',
  ':;',
  'x:',
  'a:b:c;d:e',
  ';;',
  'a:b;;a:c',
  'color: ;font:10px',
  'filter:url(data:x;y);font:10px',
  'a:one; b:two; a:three',
  'x:\n\n;',
  '/*;*/k:1',
  'color:#fff;\nbackground:linear-gradient(white,white)',
];
const digest = createHash('sha256');
let count = 0;
function check(css) {
  const a = original(css),
    b = edited(css);
  assert.deepEqual(Object.entries(a), Object.entries(b), JSON.stringify(css));
  assert.equal(Object.getPrototypeOf(a), Object.getPrototypeOf(b));
  digest.update(JSON.stringify([css, Object.entries(a)]));
  count++;
}
for (const input of source) check(input);
for (let n = 0; n < 25000; n++) {
  let css = '';
  const length = next(50);
  for (let i = 0; i < length; i++) css += parts[next(parts.length)];
  check(css);
}
console.log(JSON.stringify({ mode, count, hash: digest.digest('hex') }));
