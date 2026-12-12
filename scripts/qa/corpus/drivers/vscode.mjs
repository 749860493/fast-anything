import { readdirSync } from 'node:fs';
import { fuzzyScore } from './src/vs/base/common/filters.ts';

const words = readdirSync('src/vs', { recursive: true })
  .filter((name) => name.endsWith('.ts'))
  .map((path) => path.replaceAll('\\', '/'))
  .sort()
  .map((word) => [word, word.toLowerCase()]);
const queries = [
  'ext',
  'ctrl',
  'editor',
  'file',
  'term',
  'edit',
  'wkb',
  'view',
  'mon',
  'base',
  'btn',
  'conf',
  'svc',
  'test',
  'cmd',
  'code',
];
let checksum = 0,
  matched = 0;
for (let i = 0; i < 2; i++) {
  for (const q of queries) {
    for (const [word, low] of words) {
      const match = fuzzyScore(q, q, 0, word, low, 0);
      if (match) {
        matched++;
        for (const n of match) checksum = (checksum * 31 + n) >>> 0;
      }
    }
  }
}
console.log(JSON.stringify({ files: words.length, matched, checksum }));
