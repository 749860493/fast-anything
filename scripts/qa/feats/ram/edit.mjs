import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const target = 'networkx/readwrite/graphml.py';
export const lf = (s) => s.replaceAll('\r\n', '\n');
export function candidate(original) {
  const helper = lf(readFileSync(new URL('./plain.py', import.meta.url), 'utf8')).trimEnd();
  const marker = '    writer = GraphMLWriter(\n';
  const call = '    if _write_plain_graphml(G, path, encoding, prettyprint):\n        return\n';
  const end = '    writer.dump(path)\n';
  assert.ok(original.indexOf(marker) > original.indexOf('def write_graphml_xml('));
  assert.ok(original.indexOf(marker) < original.indexOf(end));
  assert.equal(original.split(end).length, 2, 'Unexpected GraphML writer');
  return original.replace(marker, call + marker).replace(end, end + '\n\n' + helper + '\n');
}
export function edit(workspace) {
  assert.match(workspace, /[\\/]a[1-9]\d*[\\/]edit$/);
  const path = join(workspace, target);
  assert.equal(realpathSync(path), path);
  assert.equal(lstatSync(path).nlink, 1);
  const original = readFileSync(path, 'utf8');
  const next = candidate(lf(original));
  writeFileSync(path, original.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next);
}
