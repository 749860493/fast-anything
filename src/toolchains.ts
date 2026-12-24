import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';

// Ranking needs presence only. Executing every compiler belongs to doctor.
export function executableLookup(installed?: Record<string, string | null>) {
  const cache = new Map<string, boolean>();
  const paths = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  const suffix = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  return (name: string) => {
    if (installed) return Object.hasOwn(installed, name) && !!installed[name];
    if (!cache.has(name)) {
      const found = paths.some((dir) =>
        suffix.some((ext) => {
          const path = join(dir.replace(/^"|"$/g, ''), name + ext);
          try {
            if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
            accessSync(path, constants.X_OK);
            return true;
          } catch {
            return false;
          }
        }),
      );
      cache.set(name, found);
    }
    return cache.get(name) ?? false;
  };
}
