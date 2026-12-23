import { packedSnapshot } from './snapshot.js';
import { dependencyFolders, mountDependencies } from './ts/dependencies.js';
import { homedir } from 'node:os';
import { rm } from 'node:fs/promises';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { join, resolve, relative, isAbsolute, dirname, sep } from 'node:path';
import {
  mkdirSync,
  realpathSync,
  existsSync,
  writeFileSync,
  readFileSync,
  statSync,
  lstatSync,
  readdirSync,
  unlinkSync,
  rmSync,
} from 'node:fs';
import { atomic, hash, nonce, read, errorText, programPath } from './system.js';
import { idSchema, type Attempt, type Session } from './model.js';

const settings = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.longpaths=true',
  '-c',
  'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
  '-c',
  'core.safecrlf=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'user.name=Fast Anything',
  '-c',
  'user.email=local@fast.invalid',
  '-c',
  'core.quotePath=false',
];
const environment = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
for (const key of Object.keys(environment))
  if (
    /^GIT_(DIR|INDEX_FILE|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG.*)$/.test(
      key,
    )
  )
    Reflect.deleteProperty(environment, key);
export function git(cwd: string, args: string[], input?: Buffer, env: NodeJS.ProcessEnv = {}) {
  try {
    return execFileSync(programPath('git'), [...settings, ...args], {
      cwd,
      input,
      encoding: 'utf8',
      env: { ...environment, ...env },
      maxBuffer: 24 * 1024 * 1024,
      stdio: 'pipe',
      windowsHide: true,
      timeout: 120000,
    });
  } catch (e) {
    throw new Error(
      'Git failed in ' +
        cwd +
        '. ' +
        errorText((e as { stderr?: string }).stderr || e)
          .trim()
          .slice(-900),
    );
  }
}
async function importSnapshot(base: string, data: AsyncIterable<Buffer>) {
  const child = spawn(programPath('git'), [...settings, 'fast-import', '--quiet', '--done'], {
    cwd: base,
    env: environment,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let message = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    message = (message + chunk).slice(-900);
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('Git snapshot failed. ' + message.trim()));
    });
  });
  const [delivery, importer] = await Promise.allSettled([pipeline(data, child.stdin), exit]);
  if (delivery.status === 'rejected' && delivery.reason?.code !== 'EPIPE') throw delivery.reason;
  if (importer.status === 'rejected') throw importer.reason;
  if (delivery.status === 'rejected') throw delivery.reason;
}

const inside = (dir: string, file: string) => {
  const rel = relative(dir, file);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
export function safe(dir: string, file: string) {
  dir = resolve(dir);
  if (
    !file ||
    file.includes('\\') ||
    isAbsolute(file) ||
    file.split('/').some((s) => ['', '.', '..', '.git'].includes(s.toLowerCase()) || s.includes(':'))
  )
    throw new Error('Invalid candidate path');
  const dest = resolve(dir, file);
  if (!inside(dir, dest)) throw new Error('Path escapes checkout');
  let part = dest;
  while (part !== dir) {
    try {
      if (lstatSync(part).isSymbolicLink()) throw new Error('Refusing linked path ' + file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const next = dirname(part);
    if (next === part) throw new Error('Path escapes checkout');
    part = next;
  }
  return dest;
}
const ignored = [
  '.fast',
  'node_modules',
  '.venv',
  '__pycache__/',
  '*.pyc',
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.envrc',
  'id_rsa',
  'id_ed25519',
  'target/',
  '.DS_Store',
];
function configure(tree: string) {
  const info = join(tree, '.git', 'info');
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, 'exclude'), ignored.join('\n') + '\n');
  // Mirror the current files exactly, including mixed CRLF and LF repositories.
  // Never run clean/smudge filters when snapshotting the user's working tree.
  writeFileSync(join(info, 'attributes'), '* -text -crlf -filter -ident !working-tree-encoding\n');
}
const privateNames = [
  'node_modules',
  '.venv',
  '.fast',
  '.env',
  '.env.*',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.envrc',
  'id_rsa',
  'id_ed25519',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
];
const exclusions = privateNames.flatMap((name) => [
  ':(exclude,icase,glob)**/' + name,
  ':(exclude,icase,glob)**/' + name + '/**',
]);

// Ask the real repository for its inventory, including ignore rules inherited
// from parent folders. Stage only working-tree bytes into our private index.
// update-index reads literal NUL-delimited paths, so glob-like filenames stay literal.
function projectFiles(root: string) {
  let dir = root;
  while (!existsSync(join(dir, '.git'))) {
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
  const list = git(root, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    ...ignored.map((name) => '--exclude=' + name),
    '-z',
    '--',
    '.',
    ...exclusions,
  ]);
  if (!list && dir !== root) {
    // A standalone project explicitly selected under an ignored parent
    // (e.g. a scratch checkout under target/) still owns its local ignore file.
    const ignored = spawnSync(programPath('git'), [...settings, 'check-ignore', '-q', '--', '.'], {
      cwd: root,
      env: environment,
      windowsHide: true,
    });
    if (ignored.status === 0) return;
  }
  return list;
}
export function diagnoseExcludedProgram(
  root: string,
  base: string,
  message: string,
  hasBuild: boolean,
): string | undefined {
  const match = /cannot find the program\s+([^\r\n]+)/i.exec(message);
  const raw = match?.[1]?.trim().replace(/^['"`]|['"`.,:;]+$/g, '');
  if (!raw || isAbsolute(raw) || (!raw.includes('/') && !raw.includes('\\'))) return;
  const rel = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel || rel.split('/').some((part) => !part || part === '..')) return;
  const srcPath = resolve(root, rel);
  const snapPath = resolve(base, rel);
  if (!inside(root, srcPath) || !existsSync(srcPath) || existsSync(snapPath)) return;

  const ignoredBySnapshot = ignored.some((rule) => {
    const cleanRule = rule.replace(/\/$/, '');
    return rel.split('/').includes(cleanRule);
  });
  let ignoredByGit = false;
  let gitIgnoreRule: string | undefined;
  if (
    existsSync(join(root, '.git')) ||
    spawnSync(programPath('git'), [...settings, 'rev-parse', '--git-dir'], {
      cwd: root,
      env: environment,
      windowsHide: true,
    }).status === 0
  ) {
    const check = spawnSync(programPath('git'), [...settings, 'check-ignore', '-v', '--', rel], {
      cwd: root,
      env: environment,
      encoding: 'utf8',
      windowsHide: true,
    });
    ignoredByGit = check.status === 0;
    if (ignoredByGit) {
      const firstLine = (check.stdout ?? '').split(/\r?\n/).find(Boolean);
      const rule = firstLine?.split('\t')[0]?.trim();
      if (rule) gitIgnoreRule = rule;
    }
  }
  if (!ignoredByGit && !ignoredBySnapshot) return;

  const reason = ignoredByGit
    ? gitIgnoreRule
      ? `excluded by .gitignore (${gitIgnoreRule} matching ${rel})`
      : `excluded by .gitignore (${rel})`
    : `excluded from isolated snapshots (${rel})`;
  if (hasBuild) {
    return (
      `Cannot find ${raw} in the isolated snapshot after running [checks].build: ` +
      `it exists in your workspace, but was ${reason} and the build step did not recreate it inside the snapshot.`
    );
  }
  const cargoMatch = /^target\/(?:[^/]+\/)?(release|debug)\/([^/]+?)(?:\.exe)?$/i.exec(rel);
  if (cargoMatch && existsSync(join(root, 'Cargo.toml'))) {
    const profileFlag = cargoMatch[1] === 'release' ? ' --release' : '';
    const binName = cargoMatch[2]!;
    return (
      `Cannot find ${raw} in the isolated snapshot: it exists in your workspace, but ${rel} is ${reason}. ` +
      `Run via Cargo so Fast Anything builds inside the isolated copy ` +
      `(e.g. fast-anything scan -- cargo run${profileFlag} --bin ${binName} -- <args>), ` +
      `or configure [checks].build in fast.toml.`
    );
  }
  return (
    `Cannot find ${raw} in the isolated snapshot: it exists in your workspace, but ${rel} is ${reason}. ` +
    `Configure [checks].build in fast.toml so Fast Anything builds it inside the isolated copy, ` +
    `or run it through its build/runtime launcher.`
  );
}
export function commit(dir: string, message: string) {
  git(dir, ['commit', '--no-verify', '--allow-empty', '-qm', message]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}
function index(root: string, base: string, indexFile: string, source = projectFiles(root)) {
  const flags = ['--git-dir=' + join(base, '.git'), '--work-tree=' + root];
  const env = { GIT_INDEX_FILE: indexFile };
  if (source === undefined) git(root, [...flags, 'add', '-A', '--', '.', ...exclusions], undefined, env);
  else
    git(root, [...flags, 'update-index', '--add', '--remove', '-z', '--stdin'], Buffer.from(source), env);
  const records = git(root, [...flags, 'ls-files', '--stage', '-z'], undefined, env).split('\0');
  const link = records.find((item) => /^(120000|160000) /.test(item));
  if (link)
    throw new Error(
      'Linked sources or submodules require a narrower project root. ' + link.split('\t').at(-1),
    );
  return git(root, [...flags, 'write-tree'], undefined, env).trim();
}
export class Vault {
  readonly root: string;
  readonly home: string;
  constructor(cwd: string) {
    this.root = realpathSync(cwd);
    this.home = resolve(
      process.env.FAST_ANYTHING_HOME || join(homedir(), '.fast-anything'),
      'v3',
      hash(this.root).slice(0, 16),
    );
    if (inside(this.root, this.home) || this.home === this.root)
      throw new Error(
        'Choose a project folder below your home, or set FAST_ANYTHING_HOME outside the project.',
      );
  }
  dir(id: string) {
    return join(this.home, idSchema.parse(id));
  }
  hasWriter() {
    try {
      const pid = Number(readFileSync(join(this.home, 'session.lock'), 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) return true;
      process.kill(pid, 0);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code !== 'ENOENT' && code !== 'ESRCH';
    }
  }
  async locked<T>(task: () => Promise<T>) {
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const lock = join(this.home, 'session.lock');
    for (let i = 0; ; i++) {
      try {
        writeFileSync(lock, String(process.pid), { flag: 'wx' });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i > 0) throw e;
        const pid = Number(readFileSync(lock, 'utf8'));
        if (!pid) {
          // Left empty by a run that stopped between creating and writing it.
          if (Date.now() - statSync(lock).mtimeMs < 30_000)
            throw new Error('Another comparison is starting');
          unlinkSync(lock);
          continue;
        }
        try {
          process.kill(pid, 0);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ESRCH') {
            unlinkSync(lock);
            continue;
          }
          throw e;
        }
        throw new Error('Another comparison is running for this project');
      }
    }
    try {
      return await task();
    } finally {
      unlinkSync(lock);
    }
  }
  list() {
    if (!existsSync(this.home)) return [];
    return readdirSync(this.home)
      .filter((n) => idSchema.safeParse(n).success && existsSync(join(this.home, n, 'session.json')))
      .sort()
      .reverse();
  }
  load(id?: string) {
    const key = id ?? this.list()[0];
    if (!key) throw new Error('No session yet. Run fast-anything scan -- <command>');
    const s = read<Session>(join(this.dir(key), 'session.json'));
    if (s.id !== key || s.root !== this.root) throw new Error('Session belongs to a different project');
    return s;
  }
  save(s: Session) {
    atomic(join(this.dir(s.id), 'session.json'), JSON.stringify(s, null, 2));
  }
  reserve() {
    const id = Date.now().toString(36) + '-' + nonce();
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    mkdirSync(this.dir(id), { mode: 0o700 });
    return id;
  }
  // An interrupted checkout can be large and never reaches session history.
  // Limit cleanup to a new direct child, before metadata or a trial exists.
  async discardPending(id: string) {
    const state = this.dir(id);
    if (!existsSync(state)) return;
    if (
      !/^[a-z0-9]+-[a-f0-9]{10}$/.test(id) ||
      lstatSync(state).isSymbolicLink() ||
      realpathSync(state) !== join(realpathSync(this.home), id) ||
      existsSync(join(state, 'session.json')) ||
      readdirSync(state).some((name) => /^a[0-9]+$/.test(name))
    )
      return;
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  async snapshot(progress: (message: string) => void = () => {}, id = this.reserve()) {
    const state = this.dir(id),
      base = join(state, 'base');
    mkdirSync(base, { mode: 0o700 });
    git(base, ['init', '-q', '-b', 'baseline']);
    git(base, ['config', 'core.autocrlf', 'false']);
    if (process.platform === 'win32') git(base, ['config', 'core.longpaths', 'true']);
    configure(base);
    const source = projectFiles(this.root);
    let tree: string, sha: string;
    if (process.platform === 'win32' && source && source.split('\0', 129).length > 128) {
      await importSnapshot(base, packedSnapshot(this.root, source, progress));
      progress('Creating the isolated copy');
      git(base, ['-c', 'checkout.workers=4', 'read-tree', '--reset', '-u', 'HEAD']);
      [sha, tree] = git(base, ['rev-parse', 'HEAD', 'HEAD^{tree}']).trim().split(/\r?\n/) as [
        string,
        string,
      ];
    } else {
      tree = index(this.root, base, join(base, '.git/index'), source);
      git(base, ['checkout-index', '-a']);
      sha = commit(base, 'Snapshot');
    }
    const paths = git(base, ['ls-files', '-z']).split('\0').filter(Boolean);
    if (!paths.length) throw new Error('No source files found in ' + this.root);
    const modules = dependencyFolders(this.root, paths);
    mountDependencies(this.root, base, modules);
    return { id, state, base, tree, modules, commit: sha };
  }
  clone(s: Pick<Session, 'id' | 'commit' | 'modules'>, dest: string) {
    const base = join(this.dir(s.id), 'base');
    if (!inside(this.dir(s.id), dest) || existsSync(dest))
      throw new Error('Expected a new private checkout');
    git(this.dir(s.id), [
      'clone',
      '--shared',
      '--no-checkout',
      '--config',
      'core.autocrlf=false',
      '--config',
      'core.longpaths=true',
      '-q',
      base,
      dest,
    ]);
    configure(dest);
    if (git(dest, ['rev-parse', 'HEAD']).trim() !== s.commit)
      throw new Error('Snapshot changed. Scan again.');
    git(dest, ['-c', 'checkout.workers=4', 'read-tree', '--reset', '-u', 'HEAD']);
    const modules = s.modules ?? dependencyFolders(this.root, git(dest, ['ls-files', '-z']).split('\0'));
    mountDependencies(this.root, dest, modules);
  }
  patch(s: Session, a: Attempt, extra?: string) {
    const dir = join(this.dir(s.id), idSchema.parse(a.id), 'edit');
    // Inspect the entire trial without staging or unstaging the editor's work.
    const index = join(this.dir(s.id), a.id, 'trial-index-' + nonce());
    const env = { GIT_INDEX_FILE: index };
    try {
      git(dir, ['read-tree', s.commit], undefined, env);
      git(dir, ['add', '-A', '--', '.', ...exclusions], undefined, env);
      const flags = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', s.commit];
      const paths = git(dir, [...flags, '--name-only', '-z'], undefined, env)
        .split('\0')
        .filter(Boolean);
      const allowed = new Set([a.focus.file, ...(a.additional ?? []).map((h) => h.focus.file)]);
      for (const file of allowed)
        if (!paths.includes(file)) throw new Error('No change to the selected function file ' + file);
      const base = join(this.dir(s.id), 'base');
      for (const p of paths) {
        if (
          !allowed.has(p) &&
          !(
            a.choice.kind === 'port' &&
            (/^native\/[A-Za-z0-9_./-]+\.(?:py|rs|zig|c|cpp|h|go|toml|js|mjs|json|md|lock|cc|hpp|ts|cjs)$/.test(
              p,
            ) ||
              (extra && p.startsWith('native/') && p.endsWith('.' + extra))) &&
            !existsSync(safe(base, p))
          )
        )
          throw new Error('Out of scope change to ' + p);
        const file = safe(dir, p);
        if (!statSync(file).isFile() || statSync(file).size > 2_000_000 || readFileSync(file).includes(0))
          throw new Error('Only small text sources may be submitted');
      }
      const patch = git(dir, [...flags, '--full-index', '--binary'], undefined, env);
      if (
        patch.length > 500000 ||
        /^(?:old mode |new mode |new file mode (?!100644|100755)|deleted file mode |GIT binary patch)/m.test(
          patch,
        )
      )
        throw new Error('Invalid patch size or mode change');
      return { paths, patch };
    } finally {
      rmSync(index, { force: true });
    }
  }
  deliver(s: Session, a: Attempt, undo: boolean) {
    if (!a.patch || !a.files || a.result?.status !== 'keep')
      throw new Error('Only verified winners can be applied');
    const dir = this.dir(s.id),
      base = join(dir, 'base');
    const proof = join(dir, idSchema.parse(a.id), 'proof-' + a.patch.slice(0, 16));
    const diff = readFileSync(join(dir, a.id, 'change.patch'));
    if (hash(diff) !== a.patch) throw new Error('Patch changed. Verify again.');
    if (!undo) {
      const tmp = join(dir, 'index-' + nonce());
      try {
        if (index(this.root, base, tmp) !== s.tree)
          throw new Error('Project changed since scan. Rescan before applying.');
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    const changes = Object.entries(a.files).map(([path, digests]) => {
      const dst = safe(this.root, path);
      const src = safe(undo ? base : proof, path);
      const before = existsSync(dst) ? readFileSync(dst) : null,
        after = existsSync(src) ? readFileSync(src) : null;
      if (
        (before ? hash(before) : null) !== digests[undo ? 1 : 0] ||
        (after ? hash(after) : null) !== digests[undo ? 0 : 1]
      )
        throw new Error('Refusing to overwrite changed file ' + path);
      return { dst, before, after, mode: statSync(before ? dst : src).mode & 0o777 };
    });
    const put = (dst: string, bytes: Buffer | null, mode: number) =>
      bytes === null ? unlinkSync(dst) : atomic(dst, bytes, mode);
    const done: typeof changes = [];
    try {
      for (const c of changes) {
        put(c.dst, c.after, c.mode);
        done.push(c);
      }
      if (undo) {
        s.undone = a.id;
        delete s.applied;
      } else {
        s.applied = a.id;
        delete s.undone;
      }
      this.save(s);
    } catch (e) {
      for (const c of done.reverse()) put(c.dst, c.before, c.mode);
      throw e;
    }
  }
}
