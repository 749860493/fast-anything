import { marked } from './src/marked.ts';
import { createHash } from 'node:crypto';
const document = Array.from({ length: 48 }, (_, i) =>
  [
    '## Entry ' + i,
    '',
    'A **release** with [details](https://example.org/doc/' + i + ') and `two` items.',
    '',
    '- [x] Tested',
    '- [ ] Reviewed',
    '',
    '| A | B |',
    '|---|---|',
    '| ' + i + ' | notes |',
    '',
    '```ts',
    'let i = ' + i,
    '```',
    '',
  ].join('\n'),
).join('\n');
const hash = createHash('sha256');
for (let i = 0; i < 65; i++) hash.update(marked.parse(document));
console.log(hash.digest('hex'));
