// Exercise Fast Anything's actual TypeScript/JavaScript indexer on committed
// test sources. Only deterministic symbol metadata reaches the equality check.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { parseUnit } from '../../src/ts/syntax.ts';

const paths = readdirSync('tests')
  .filter((name) => /^v4-.*\.test\.mjs$/.test(name))
  .sort();
if (!paths.length) throw new Error('No V4 tests available for indexing.');
const digest = createHash('sha256');
let count = 0;
for (const name of paths) {
  const file = 'tests/' + name;
  const unit = parseUnit(file, readFileSync(file, 'utf8'));
  const symbols = unit.functions.map((f) => [f.name, f.line, f.end]);
  digest.update(JSON.stringify([name, symbols]) + '\n');
  count += symbols.length;
}
if (!count) throw new Error('The parser returned no functions.');
console.log(JSON.stringify({ files: paths.length, functions: count, sha256: digest.digest('hex') }));
