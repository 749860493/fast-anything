import { createHash } from 'node:crypto';
import { paths, queries, rank } from './search.mjs';

const hash = createHash('sha256').update(JSON.stringify(paths));
let matches = 0;
for (const query of queries) {
  const hits = rank(query);
  matches += hits.length;
  hash.update(JSON.stringify([query, hits]));
}
console.log(
  JSON.stringify({
    paths: paths.length,
    queries: queries.length,
    calls: paths.length * queries.length,
    matches,
    sha256: hash.digest('hex'),
  }),
);
