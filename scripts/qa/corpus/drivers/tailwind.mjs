import { parse, toCss } from './packages/tailwindcss/src/value-parser.ts';
import { segment } from './packages/tailwindcss/src/utils/segment.ts';
const values = Array.from(
  { length: 400 },
  (_, i) =>
    'clamp(1rem, calc(var(--size-' +
    (i % 32) +
    ', 2rem) + ' +
    i +
    'px), 20vw) linear-gradient(red, rgba(0,0,0,.5))',
);
let n = 0;
for (let pass = 0; pass < 150; pass++)
  for (const text of values) {
    const roundtripped = toCss(parse(text));
    const pieces = segment(roundtripped, ' ');
    n = (Math.imul(n, 17) + roundtripped.length + pieces.length) >>> 0;
  }
console.log(n);
