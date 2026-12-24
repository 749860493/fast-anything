import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { probeTool } from './system.js';

// An explicit port plan checks built-in compilers. Never launch arbitrary
// tool names supplied by a project, or search the checkout via a relative PATH.
const compilers = new Set([
  'clang++',
  'g++',
  'rustc',
  'zig',
  'go',
  'clang',
  'gfortran',
  'swiftc',
  'nvcc',
  'dotnet',
  'javac',
  'kotlinc',
  'wat2wasm',
]);
export function executableLookup(installed?: Record<string, string | null>, verify = false) {
  const cache = new Map<string, boolean>();
  const paths = (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ''))
    .filter(isAbsolute);
  const env = { ...process.env, PATH: paths.join(delimiter) };
  const suffix = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  return (name: string) => {
    if (installed) return Object.hasOwn(installed, name) && !!installed[name];
    if (!cache.has(name)) {
      const found = paths.some((dir) =>
        suffix.some((ext) => {
          const path = join(dir, name + ext);
          try {
            if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
            accessSync(path, constants.X_OK);
            return true;
          } catch {
            return false;
          }
        }),
      );
      cache.set(name, found && (!verify || !compilers.has(name) || probeTool(name, { env }) !== null));
    }
    return cache.get(name) ?? false;
  };
}
