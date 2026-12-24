// Publishes the npm packages from release binaries.
//   node scripts/publish.mjs <version> <dir with bin-<rust target>/fa-worker[.exe] and fa-profiler[.exe]>
//        [--assemble] [--dry-run] [--stage] [--tag NAME]
// One package per platform (@el4cteo/fast-anything-<os>-<cpu>) holds the worker and the profiler.
// The @el4cteo/fast-anything package holds the CLI and selects one of them as an optional dependency.
// --assemble: write the packages to target/npm and send nothing.
// --stage: npm stage publish, for tokens that may only stage. Approve each version with 2FA on npmjs.com.
// Build dist/ first with npm run build:ts. Packages are written to target/npm before anything is sent.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const [version, dist] = args;
if (!version || !dist || version.startsWith('--') || dist.startsWith('--'))
  throw new Error('usage: node scripts/publish.mjs <version> <dist> [--dry-run] [--stage] [--tag NAME]');
const assemble = args.includes('--assemble');
const dry = args.includes('--dry-run');
const stage = args.includes('--stage');
const tag = args.includes('--tag') ? args[args.indexOf('--tag') + 1] : undefined;
if (!assemble && !dry && version.includes('-') && (!tag || tag.startsWith('-') || tag === 'latest'))
  throw new Error('Prereleases require an explicit non-default distribution tag such as --tag alpha.');
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const out = join(root, 'target', 'npm');
rmSync(out, { recursive: true, force: true });

export const TARGETS = {
  'x86_64-pc-windows-msvc': ['win32', 'x64'],
  'aarch64-pc-windows-msvc': ['win32', 'arm64'],
  'x86_64-unknown-linux-gnu': ['linux', 'x64'],
  'aarch64-unknown-linux-gnu': ['linux', 'arm64'],
  'aarch64-apple-darwin': ['darwin', 'arm64'],
  'x86_64-apple-darwin': ['darwin', 'x64'],
};
const main = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (main.version !== version) throw new Error('package.json says ' + main.version + ', not ' + version);
if (!existsSync(join(root, 'dist', 'cli.js')))
  throw new Error('dist/cli.js is missing. Run npm run build:ts.');
const write = (dir, pkg) => writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
const publish = (dir) => {
  const provenance = process.env.GITHUB_ACTIONS ? ['--provenance'] : [];
  const command = [
    ...(stage ? ['stage'] : []),
    'publish',
    '--access',
    'public',
    ...(tag ? ['--tag', tag] : []),
    ...(dry ? ['--dry-run'] : provenance),
  ];
  execFileSync('npm', command, { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
};

// Assemble every package before the first upload. A missing binary stops the release whole.
const staged = [];
const optionalDependencies = {};
for (const [target, [os, cpu]] of Object.entries(TARGETS)) {
  const name = '@el4cteo/fast-anything-' + os + '-' + cpu;
  const dir = join(out, 'fast-anything-' + os + '-' + cpu);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  for (const stem of ['fa-worker', 'fa-profiler']) {
    const file = stem + (os === 'win32' ? '.exe' : '');
    const src = join(dist, 'bin-' + target, file);
    if (!existsSync(src)) throw new Error('missing ' + src);
    copyFileSync(src, join(dir, 'bin', file));
    chmodSync(join(dir, 'bin', file), 0o755);
  }
  for (const f of ['LICENSE-MIT', 'LICENSE-APACHE']) copyFileSync(join(root, f), join(dir, f));
  write(dir, {
    name,
    version,
    description: 'The ' + os + '-' + cpu + ' worker and profiler for Fast Anything.',
    repository: main.repository,
    license: main.license,
    os: [os],
    cpu: [cpu],
    ...(os === 'linux' ? { libc: ['glibc'] } : {}),
    files: ['bin', 'LICENSE-*'],
  });
  optionalDependencies[name] = version;
  staged.push(dir);
}

const dir = join(out, 'fast-anything');
mkdirSync(dir, { recursive: true });
// bin/ in a checkout holds one platform's local build. A release takes binaries from the packages above.
const files = main.files.filter((f) => f !== 'bin');
for (const entry of files) {
  if (entry === 'LICENSE-*') {
    for (const f of ['LICENSE-MIT', 'LICENSE-APACHE']) copyFileSync(join(root, f), join(dir, f));
  } else if (entry.includes('*')) {
    // npm reads these as patterns. Only "folder/*.ext" is used here: copy the files it names.
    const folder = dirname(entry);
    const [before, after] = basename(entry).split('*');
    if (folder.includes('*') || after === undefined || basename(entry).split('*').length !== 2)
      throw new Error('unsupported pattern in files: ' + entry);
    const names = readdirSync(join(root, folder)).filter(
      (name) =>
        name.length >= before.length + after.length && name.startsWith(before) && name.endsWith(after),
    );
    if (!names.length) throw new Error('no file matches ' + entry);
    mkdirSync(join(dir, folder), { recursive: true });
    for (const name of names) copyFileSync(join(root, folder, name), join(dir, folder, name));
  } else cpSync(join(root, entry), join(dir, entry), { recursive: true });
}
const { devDependencies: _dev, scripts: _scripts, ...released } = main;
write(dir, { ...released, files, optionalDependencies, publishConfig: { access: 'public' } });
staged.push(dir);

if (assemble) console.log('Assembled ' + staged.length + ' packages in ' + out);
else for (const each of staged) publish(each);
