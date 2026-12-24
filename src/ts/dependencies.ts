import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';

const linkFolder = (source: string, target: string) =>
  symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
const belongs = (rel: string) => !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
const portable = (path: string) => path.split(sep).join('/');

export function dependencyFolders(root: string, paths: string[]) {
  const parents = new Set(['.']);
  for (const name of paths) {
    if (name === 'package.json' || !name.endsWith('/package.json')) continue;
    let dir = dirname(name);
    while (!parents.has(dir) && dir !== dirname(dir)) {
      parents.add(dir);
      dir = dirname(dir);
    }
  }
  return [...parents]
    .map((dir) => portable(join(dir, 'node_modules')))
    .filter((folder) => existsSync(join(root, folder)));
}

// External dependencies can be very large. Only expose their installed package
// folders. Workspace links point at the corresponding checkout; bundler caches,
// test runner scratch space and generated launchers are private to each tree.
export function mountDependencies(root: string, tree: string, folders: readonly string[]) {
  // The native spelling on both sides: a Windows link may store a short 8.3 path,
  // which would make a workspace package look external and run the original.
  const project = realpathSync.native(root);
  const workspace = (path: string) => {
    const resolved = realpathSync.native(path),
      rel = relative(project, resolved);
    if (!belongs(rel) || rel.split(sep).includes('node_modules')) return resolved;
    if (!rel || !existsSync(join(tree, rel)))
      throw new Error('Workspace dependency is missing from the snapshot: ' + portable(rel));
    return join(tree, rel);
  };
  function mountPackage(path: string, dest: string) {
    const st = lstatSync(path);
    if (st.isDirectory()) {
      linkFolder(path, dest);
      return;
    }
    if (st.isSymbolicLink()) {
      if (!existsSync(path)) return;
      const to = workspace(path);
      if (statSync(to).isDirectory()) linkFolder(to, dest);
      else copyFileSync(to, dest);
    } else if (st.isFile()) copyFileSync(path, dest);
  }
  function mountBin(src: string, dest: string) {
    mkdirSync(dest);
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const path = join(src, entry.name),
        out = join(dest, entry.name);
      if (entry.isSymbolicLink()) {
        if (!existsSync(path)) continue;
        const to = workspace(path);
        if (process.platform === 'win32') copyFileSync(to, out);
        else symlinkSync(to, out, 'file');
      } else if (entry.isFile()) {
        const st = statSync(path);
        if (st.size > 128 * 1024) {
          copyFileSync(path, out);
          continue;
        }
        const b = readFileSync(path);
        if (b.includes(0)) {
          copyFileSync(path, out);
          continue;
        }
        const original = b.toString('utf8');
        // pnpm launchers may bake the checkout's absolute NODE_PATH into a shell script.
        const updated = original
          .replaceAll(project + sep, tree + sep)
          .replaceAll(portable(project) + '/', portable(tree) + '/');
        writeFileSync(out, updated, { mode: st.mode & 0o777, flag: 'wx' });
      }
    }
  }
  for (const folder of folders) {
    if (
      isAbsolute(folder) ||
      folder.split('/').some((s) => !s || s === '..' || s === '.' || s.includes('\\') || s.includes(':')) ||
      !/^(?:[^/]+\/)*node_modules$/.test(folder)
    )
      throw new Error('Invalid dependency folder ' + folder);
    const src = join(root, folder),
      dest = join(tree, folder);
    if (existsSync(dest) || !existsSync(src))
      throw new Error('Dependency layout changed since scan: ' + folder);
    // Both resolved: the session store may sit behind a link (/var is /private/var on macOS).
    if (!belongs(relative(realpathSync(tree), realpathSync(dirname(dest)))))
      throw new Error('Dependency folder escapes the checkout');
    mkdirSync(dest);
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const name = entry.name,
        from = join(src, name),
        to = join(dest, name);
      if (name === '.bin') {
        mountBin(from, to);
        continue;
      }
      if (name.startsWith('.') && name !== '.pnpm' && name !== '.bun') continue;
      if (name.startsWith('@') && (entry.isDirectory() || entry.isSymbolicLink())) {
        if (!existsSync(from)) continue;
        mkdirSync(to);
        for (const child of readdirSync(from)) {
          if (!child.startsWith('.')) mountPackage(join(from, child), join(to, child));
        }
      } else mountPackage(from, to);
    }
  }
  const venv = join(root, '.venv');
  if (existsSync(venv) && !existsSync(join(tree, '.venv'))) linkFolder(venv, join(tree, '.venv'));
}
