// In-memory module records, real file paths. No running Next server is modified.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { batch, cache, originModules, deleteFromRequireCache } from './subject.ts';

const mode = process.argv[2];
const test = mode === 'test';
const outside = mode === 'semantics';
const size = test || outside ? 80 : 12000;
const files = Array.from({ length: 32 }, (_, i) => realpathSync(resolve('files', String(i) + '.js')));
function run() {
  const parents = [];
  const graph = createHash('sha256');
  for (let i = 0; i < size; i++) {
    const id = originModules[i] ?? 'module-' + i;
    const mod = { id, children: [], parent: null };
    cache[id] = mod;
    parents.push(mod);
  }
  const children = [];
  for (const [i, file] of files.entries()) {
    const parent = parents[i % originModules.length];
    const leaf = parents[40 + i];
    const mod = { id: 'page-' + i, children: [leaf], parent };
    leaf.parent = mod;
    parent.children.push(mod);
    if (outside) parents[10].children.push(mod);
    children.push(leaf);
    cache[file] = mod;
  }
  // Existing children survive the update. Check their order as well as removal.
  for (const [i, parent] of parents.entries()) {
    if (i >= 40) parent.children.push(parents[i % 32], parents[32]);
  }
  if (batch) deleteFromRequireCache(files);
  else for (const file of files) deleteFromRequireCache(file);
  assert.equal(Object.keys(cache).length, size);
  for (const file of files) assert.equal(Object.hasOwn(cache, file), false);
  for (const child of children) assert.equal(child.parent, null);
  for (const [i, parent] of parents.entries()) {
    if (i === 10 && outside) continue;
    if (i < 40) assert.equal(parent.children.length, 0);
    else {
      assert.equal(parent.children.length, 2);
      assert.equal(parent.children[0], parents[i % 32]);
      assert.equal(parent.children[1], parents[32]);
    }
  }
  for (const key of Object.keys(cache)) {
    const m = cache[key];
    graph.update(JSON.stringify([key, m.parent?.id ?? null, m.children.map((c) => c.id)]));
    delete cache[key];
  }
  return graph.digest('hex');
}
const checksums = Array.from({ length: test || outside ? 1 : 4 }, run);
assert.equal(new Set(checksums).size, 1);
console.log(JSON.stringify({ size, files: files.length, batches: checksums.length, sha256: checksums[0] }));
