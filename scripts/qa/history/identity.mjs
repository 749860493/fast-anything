// Hash every file in a stable, portable order without recording the installation path.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const files = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
export function digests(dir) {
  const rows = files(dir).map((name) => [name, digest(readFileSync(join(dir, name)))]);
  return digest(JSON.stringify(rows, null, 2) + '\n');
}
export function identifyBuild(cli) {
  const dir = dirname(cli);
  const worker = join(dir, '../bin', process.platform === 'win32' ? 'fa-worker.exe' : 'fa-worker');
  return {
    cliSha256: digest(readFileSync(cli)),
    distributionSha256: digests(dir),
    workerSha256: digest(readFileSync(worker)),
    driversSha256: digests(join(import.meta.dirname, 'drivers')),
    fixtureSha256: digest(readFileSync(join(import.meta.dirname, 'fixtures.mjs'))),
    sourcesSha256: digest(readFileSync(join(import.meta.dirname, 'sources.json'))),
  };
}
