// Exercise the scan command only. Preserve every field of its JSON result.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const exe = resolve(
  'target/release',
  process.platform === 'win32' ? 'shrink-anything.exe' : 'shrink-anything',
);
const mode = process.argv[2];
assert.ok(['test', 'strict', 'scan'].includes(mode));
const hash = (data) => createHash('sha256').update(data).digest('hex');
function run() {
  const raw = execFileSync(exe, ['-C', 'field-source', 'scan', '--json'], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30000,
    windowsHide: true,
  });
  const data = JSON.parse(raw);
  assert.ok(data.metrics.files > 50 && data.candidates.length > 0);
  // Upstream sorts by reclaim descending and then by first path. Retain the entire
  // sequence of those keys. Only order the contents of contiguous exact ties.
  const groups = data.duplicates;
  for (let i = 0; i < groups.length;) {
    let end = i + 1;
    while (
      end < groups.length &&
      groups[end].reclaim === groups[i].reclaim &&
      groups[end].copies[0].path === groups[i].copies[0].path
    )
      end++;
    const sorted = groups
      .slice(i, end)
      .sort((a, b) => Buffer.compare(Buffer.from(JSON.stringify(a)), Buffer.from(JSON.stringify(b))));
    groups.splice(i, end - i, ...sorted);
    i = end;
  }
  return {
    files: data.metrics.files,
    lines: data.metrics.lines,
    candidates: data.candidates.length,
    groups: groups.length,
    digest: hash(mode === 'strict' ? raw : JSON.stringify(data)),
  };
}
if (mode === 'strict') {
  // Let V4 compare the raw observations itself. A fluctuating baseline
  // should remain inconclusive, instead of failing a local assertion.
  console.log(JSON.stringify(Array.from({ length: 6 }, run)));
} else {
  const first = run();
  const repeats = mode === 'test' ? 1 : 3;
  for (let i = 1; i < repeats; i++) assert.deepEqual(run(), first, 'Non-repeatable scan results');
  console.log(JSON.stringify({ ...first, repeats }));
}
