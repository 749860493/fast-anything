import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

// A shared editable install may import the live checkout in both private copies.
// Refuse that evidence, including redirected environments linked into reviewed trials.
export function isolatedPython(root: string, signal?: AbortSignal): boolean {
  const local = join(root, '.venv');
  try {
    const environments = new Set(
      [local, process.env.VIRTUAL_ENV].filter((v): v is string => !!v && existsSync(v)),
    );
    for (const env of environments) {
      const lib = join(env, process.platform === 'win32' ? 'Lib' : 'lib');
      if (!existsSync(lib)) continue;
      const paths =
        process.platform === 'win32'
          ? [lib]
          : readdirSync(lib)
              .filter((s) => /^python\d/.test(s))
              .map((s) => join(lib, s));
      for (const dir of paths) {
        const site = join(dir, 'site-packages');
        if (!existsSync(site)) continue;
        for (const entry of readdirSync(site)) {
          signal?.throwIfAborted();
          if (/^__editable__|\.egg-link$/i.test(entry)) return false;
          if (!/\.pth$/i.test(entry)) continue;
          const path = join(site, entry);
          if (!lstatSync(path).isFile() || statSync(path).size > 65536) return false;
          for (const row of readFileSync(path, 'utf8').split(/\r?\n/)) {
            const value = row.trim();
            if (!value || value.startsWith('#')) continue;
            if (/^import\s/.test(value)) {
              if (/editable|_finder/i.test(value)) return false;
              continue;
            }
            const dest = isAbsolute(value) ? value : join(site, value);
            if (!existsSync(dest)) continue;
            const rel = relative(realpathSync(env), realpathSync(dest));
            if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return false;
          }
        }
      }
    }
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
