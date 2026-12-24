import { readFileSync } from 'node:fs';
import { fuzzyScore } from './src/vs/base/common/filters.ts';

export const { paths, queries } = JSON.parse(readFileSync('data.json', 'utf8'));
const folded = paths.map((path) => path.toLowerCase());
const options = { firstMatchCanBeWeak: true, boostFullMatch: true };

// Re-score the entire path inventory at every keystroke. Path IDs follow git ls-files -z.
export function rank(query, inspect) {
  const lower = query.toLowerCase();
  const hits = [];
  for (let id = 0; id < paths.length; id++) {
    const score = fuzzyScore(query, lower, 0, paths[id], folded[id], 0, options);
    if (inspect) inspect(id, score);
    if (score !== undefined) hits.push([id, score]);
  }
  return hits.sort((a, b) => b[1][0] - a[1][0] || a[0] - b[0]);
}
