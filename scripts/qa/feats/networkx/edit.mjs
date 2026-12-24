// Agent-assisted candidate for NetworkX 3.7. Restrict changes to Fast Anything's edit tree.
import { readFileSync, writeFileSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
export const target = 'networkx/algorithms/cluster.py';

export function candidate(text) {
  const marker =
    '        else:\n            td_iter = _triangles_and_degree_iter(G, nodes)\n            clusterc = ';
  assert.equal(text.split(marker).length, 2, 'Unexpected NetworkX revision');
  const addition = `        elif nodes is None and type(G) is nx.Graph and not hasattr(G, "_graph"):
            adj = G._adj
            triangle_counts = {}
            # Visit higher-degree nodes first. Resolve ties by insertion order.
            for v in sorted(adj, key=lambda n: len(adj[n]), reverse=True):
                # v is absent from the counts until after this step, excluding loops.
                earlier = [w for w in adj[v] if w in triangle_counts]
                closed = 0
                while len(earlier) > 1:
                    w = earlier.pop()
                    neighbors = adj[w]
                    common = 0
                    for x in earlier:
                        if x in neighbors:
                            triangle_counts[x] += 1
                            common += 1
                    triangle_counts[w] += common
                    closed += common
                # Each unordered pair closes a triangle only at its last vertex.
                triangle_counts[v] = closed
            clusterc = {}
            for v, neighbors in adj.items():
                d = len(neighbors) - (v in neighbors)
                t = triangle_counts[v]
                clusterc[v] = 0 if t == 0 else (2 * t) / (d * (d - 1))
`;
  return text.replace(marker, addition + marker);
}

export function edit(workspace) {
  assert.match(workspace, /[\\/]a[1-9]\d*[\\/]edit$/);
  const path = join(workspace, target);
  assert.equal(realpathSync(path), path);
  assert.equal(lstatSync(path).nlink, 1);
  const original = readFileSync(path, 'utf8');
  assert.ok(!original.includes('triangle_counts = {}'));
  const next = candidate(original.replaceAll('\r\n', '\n'));
  writeFileSync(path, original.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next);
}
if (import.meta.main) edit(process.argv[2]);
