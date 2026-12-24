import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, suite, test } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { gunzipSync, gzipSync } from 'node:zlib';
import { paths, queries, rank } from './search.mjs';
import { fuzzyScore, isPatternInWord } from './src/vs/base/common/filters.ts';

const oracle = 'original.bin';
if (process.argv[2] === '--record') {
  // Before any rewrite, capture raw outputs independently of rank(), including undefined misses.
  const scores = queries.map((query) =>
    paths.map((path) =>
      fuzzyScore(query, query.toLowerCase(), 0, path, path.toLowerCase(), 0, {
        firstMatchCanBeWeak: true,
        boostFullMatch: true,
      }),
    ),
  );
  writeFileSync(oracle, gzipSync(serialize(scores)), { flag: 'wx' });
  console.log(
    JSON.stringify(
      scores.map((row, i) => ({ query: queries[i], hits: row.filter((v) => v !== undefined).length })),
    ),
  );
} else {
  const scores = deserialize(gunzipSync(readFileSync(oracle)));
  assert.equal(scores.length, queries.length);
  for (const [i, query] of queries.entries()) {
    const expected = scores[i];
    assert.equal(expected.length, paths.length);
    let next = 0;
    const hits = rank(query, (id, score) => {
      assert.equal(id, next++);
      assert.deepStrictEqual(score, expected[id], query + ' in ' + paths[id]);
    });
    assert.equal(next, paths.length);
    // Stable sort preserves Git order within score ties.
    const ordered = Array.from(expected.entries()).filter(([, value]) => value !== undefined);
    ordered.sort((a, b) => b[1][0] - a[1][0]);
    assert.deepStrictEqual(hits, ordered, 'Result order for ' + query);
  }

  // Exercise bounded subranges and UTF-16 halves outside the path corpus.
  const probes = ['', 'a', 'bc', 'xyz', 'aaa', 'a\u0000bc', '👋', '\ud83d', '\udc4b'];
  for (const word of probes)
    for (const pattern of probes) {
      for (let start = 0; start <= word.length; start++)
        for (let end = start; end <= word.length; end++) {
          let i = 0;
          for (let j = start; j < end && i < pattern.length; j++) if (word[j] === pattern[i]) i++;
          assert.equal(
            isPatternInWord(pattern, 0, pattern.length, word, start, end, false),
            i === pattern.length,
          );
        }
    }

  // Supply only the TDD globals needed by the unmodified upstream suite.
  Object.assign(globalThis, { suite, test, setup: beforeEach, teardown: afterEach });
  await import('./src/vs/base/test/common/filters.test.ts');
}
