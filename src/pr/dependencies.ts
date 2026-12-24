import { readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isolatedPython } from '../regression/python.js';
import { dependencyFolders } from '../ts/dependencies.js';

export class DependencyError extends Error {}
const unsafe = () => {
  throw new DependencyError('Review requires an independent dependency installation.');
};
const within = (dir: string, file: string) => {
  const rel = relative(dir, file);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};

// Mounts are useful for large, immutable third-party packages. A development
// link that goes back to the original source would defeat the comparison.
export function checkDependencies(root: string, files: Map<string, string>, signal: AbortSignal) {
  for (const folder of dependencyFolders(root, [...files.keys()])) {
    const path = join(root, folder);
    if (realpathSync(path) !== path) unsafe();
    const inspect = (dir: string, scopes: boolean) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        signal.throwIfAborted();
        const item = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          const to = realpathSync(item);
          if (!within(root, to)) unsafe();
        }
        if (scopes && (entry.name.startsWith('@') || entry.name === '.bin') && statSync(item).isDirectory())
          inspect(item, false);
      }
    };
    inspect(path, true);
  }

  if (!isolatedPython(root, signal)) unsafe();
}
