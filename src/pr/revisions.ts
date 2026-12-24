import { projectRoot } from '../project-root.js';
import { join } from 'node:path';
import { checkout, localGit, mount, resolveCommit, visibleGitPath } from '../regression/git.js';
import { checkDependencies } from './dependencies.js';
import { dependencyFile } from '../regression/dependencies.js';
import { hash } from '../system.js';
import { safe } from '../workspace.js';
import {
  inScope,
  maxPolicyBytes,
  policyFile,
  reviewInputs,
  readPolicy,
  type Inputs,
  type Policy,
} from './policy.js';

export type Range = {
  base: string;
  baseline: string;
  head: string;
  policyHash: string;
  changedFiles: number;
  outsideProject: number;
};

export type Plan = {
  repo: string;
  root: string;
  inputs: Inputs;
  omitted: string[];
  policy: Policy;
  range: Range;
  changed: Set<string>;
  protectedInput: boolean;
};

export const validSHA = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export async function planReview(
  dir: string,
  baseRef: string,
  headRef: string,
  signal: AbortSignal,
): Promise<Plan> {
  const root = projectRoot(dir);
  if ((await localGit(root, ['rev-parse', '--show-prefix'], signal)).trim())
    throw new Error('Start a pull request review at the repository root.');
  const base = await resolveCommit(root, baseRef, signal);
  const head = await resolveCommit(root, headRef, signal);
  const baseline = (await localGit(root, ['merge-base', '--all', base, head], signal)).trim();
  if (!validSHA(baseline)) throw new Error('Expected one common ancestor. Fetch the full history.');
  const policyEntry = async (ref: string) =>
    localGit(root, ['ls-tree', '-z', ref, '--', policyFile], signal);
  const entry = await policyEntry(base);
  if (!/^100(?:644|755) blob [0-9a-f]+\t/.test(entry))
    throw new Error('Commit ' + policyFile + ' as a regular file on the base branch first.');
  const object = base + ':' + policyFile;
  if (Number(await localGit(root, ['cat-file', '-s', object], signal)) > maxPolicyBytes)
    throw new Error('Review policy exceeds 64 KiB.');
  const text = await localGit(root, ['cat-file', 'blob', object], signal);
  const policy = readPolicy(text);
  const project = policy.project === '.' ? root : safe(root, policy.project);
  const prefix = policy.project === '.' ? '' : policy.project + '/';
  async function changedSinceFork(ref: string) {
    if (ref === baseline) return [];
    return (
      await localGit(
        root,
        [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--name-only',
          '-z',
          baseline,
          ref,
          '--',
          '.',
        ],
        signal,
      )
    )
      .split('\0')
      .filter(Boolean);
  }
  const files = await changedSinceFork(head);
  const changed = new Set(files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)));
  // A changed upstream driver is as unsafe as one edited by this PR. Commands
  // are always selected using the target branch, never from a dirty checkout.
  const config = prefix + 'fast.toml';
  const configInfo = await localGit(root, ['ls-tree', '-z', base, '--', config], signal);
  let toml = '';
  if (configInfo) {
    if (
      !/^100(?:644|755) blob [0-9a-f]+\t/.test(configInfo) ||
      Number(await localGit(root, ['cat-file', '-s', base + ':' + config], signal)) > 1024 * 1024
    )
      throw new Error('Expected a regular fast.toml no larger than 1 MiB.');
    toml = await localGit(root, ['cat-file', 'blob', base + ':' + config], signal);
  }
  const inputs = reviewInputs(policy, toml);
  const affected = (name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('.github/') || dependencyFile(lower)) return true;
    if (!lower.startsWith(prefix.toLowerCase())) return false;
    const sub = lower.slice(prefix.length);
    return (
      !name.startsWith(prefix) ||
      !visibleGitPath(name) ||
      inScope(sub, inputs.paths) ||
      /(?:^|\/)(?:package\.json|fast\.toml)$/.test(sub)
    );
  };
  const protectedInput = files.some(affected) || (await changedSinceFork(base)).some(affected);
  const range = {
    base,
    baseline,
    head,
    policyHash: hash(text),
    changedFiles: changed.size,
    outsideProject: files.length - changed.size,
  };
  const workloads = policy.workloads.filter(
    (w) => !w.whenChanged || Array.from(changed).some((f) => inScope(f, w.whenChanged!)),
  );
  const omitted = policy.workloads.filter((w) => !workloads.includes(w)).map((w) => w.id);
  return {
    repo: root,
    root: project,
    policy: { ...policy, workloads },
    inputs,
    range,
    changed,
    protectedInput,
    omitted,
  };
}

export type Pair = { dir: string; base: string; head: string };
export async function privatePair(plan: Plan, folder: string, signal: AbortSignal): Promise<Pair> {
  if (plan.protectedInput) throw new Error('The review inputs changed.');
  const left = join(folder, 'original');
  const dir = join(folder, 'proposed');
  await checkout(plan.root, plan.range.baseline, left, signal);
  const right = await checkout(plan.root, plan.range.head, dir, signal);
  const base = (await localGit(left, ['rev-parse', 'HEAD'], signal)).trim();
  const head = (await localGit(dir, ['rev-parse', 'HEAD'], signal)).trim();
  if (!validSHA(base) || !validSHA(head)) throw new Error('Could not pin both snapshots.');
  // Make both sanitized trees available to guard. No ref or remote goes into
  // the source repository and the alternate is local to these two processes.
  const source = [join(left, '.git', 'objects')];
  await localGit(dir, ['update-ref', 'refs/fast-anything/base', base], signal, undefined, source);
  await localGit(dir, ['repack', '-aq'], signal, undefined, source);
  checkDependencies(plan.root, right.files, signal);
  mount(plan.root, dir, right.files, signal);
  return { dir, base, head };
}

// The public patch has repo-relative paths even when the measured project is
// nested. Only a single already-verified changed source file may be exported.
export async function stageFix(pair: Pair, plan: Plan, path: string, patch: string, signal: AbortSignal) {
  const { dir, head } = pair;
  if (
    !plan.changed.has(path) ||
    !inScope(path, plan.policy.suggest) ||
    inScope(path.toLowerCase(), plan.inputs.paths)
  )
    throw new Error('The proposed change is outside the review scope.');
  const git = (args: string[], input?: string) => localGit(dir, args, signal, input);
  if (
    (await git(['rev-parse', 'HEAD'])).trim() !== head ||
    (await git(['write-tree'])).trim() !== (await git(['rev-parse', head + '^{tree}'])).trim()
  )
    throw new Error('The private trial changed before verification.');
  await git(['diff', '--quiet', '--no-ext-diff', '--no-textconv', head]);
  await git(['apply', '--index', '--whitespace=nowarn', '-'], patch);
  const changed = await git(['diff', '--cached', '--name-only', '-z', '--no-renames', head]);
  if (changed !== path + '\0') throw new Error('Expected exactly one reviewed file.');
  await git(['commit', '--no-verify', '-qm', 'Review the verified change']);
  const fixed = (await git(['rev-parse', 'HEAD'])).trim();
  if (!validSHA(fixed) || (await git(['rev-parse', 'HEAD^'])).trim() !== head)
    throw new Error('Unexpected parent of the patch.');
  const prefix = plan.policy.project === '.' ? '' : plan.policy.project + '/';
  const diff = await git([
    'diff',
    '--binary',
    '--full-index',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--src-prefix=a/' + prefix,
    '--dst-prefix=b/' + prefix,
    head,
    fixed,
    '--',
    path,
  ]);
  if (
    !diff ||
    Buffer.byteLength(diff) > 500000 ||
    /^(?:old mode |new mode |new file mode |deleted file mode |GIT binary patch)/m.test(diff)
  )
    throw new Error('Unsupported patch format.');
  await git(
    ['apply', '--reverse', '--check', '--index', '-p' + String(prefix.split('/').length), '-'],
    diff,
  );
  return { fixed, diff };
}
