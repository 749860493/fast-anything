// Compare the normalization routines used by formatStreamText on already decoded text.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixBackspace, fixCarriageReturn } from './subject.ts';

function render(input) {
  return fixCarriageReturn(fixBackspace(input));
}

const test = process.argv[2] === 'test';
if (test) {
  for (const [input, expected] of [
    ['', ''],
    ['abcdef\rxy\rz', 'zycdef'],
    ['abc\r', 'abc\r'],
    ['a\r\nb', 'a\nb'],
    ['é❤\rX', 'X❤'],
    ['abc\b\bX\rY', 'YX'],
    ['abc\r$xy', 'abc\r$xy'],
    ['data $9\nprogress\rX', 'data $9\nXrogress'],
    ['a\rx\nb\ry', 'x\ny'],
    ['漢字\rY\u2028a\rb', 'Y字\u2028b'],
  ])
    assert.equal(render(input), expected);
} else {
  const count = 2048;
  const lines = [];
  const expected = [];
  for (let i = 0; i < count; i++) {
    const key = String(i).padStart(5, '0');
    const base = 'processing sample ' + key + ' [' + '='.repeat(32) + ']';
    const final = 'finished sample ' + key;
    lines.push(base + '\r' + final + '\n');
    expected.push(final + base.slice(final.length) + '\n');
  }
  const input = lines.join('');
  const text = render(input);
  assert.equal(text, expected.join(''));
  console.log(
    JSON.stringify({
      records: count,
      bytes: Buffer.byteLength(input),
      sha256: createHash('sha256').update(text).digest('hex'),
    }),
  );
}
