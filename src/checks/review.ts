import { constants, copyFileSync, lstatSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Attempt, Progress, ReviewPlan, Session, Timing } from '../model.js';
import { commit, git, safe, Vault } from '../workspace.js';
import { hash, nonce } from '../system.js';
import { copy } from '../checkout.js';
import { runRegression } from '../regression/index.js';
import { needsGraphics } from '../limits.js';
import { runChecks } from './index.js';
import { assertReview } from './plan.js';

type Candidate = {
  vault: Vault;
  session: Session;
  attempt: Attempt;
  plan: ReviewPlan;
  proof: string;
  patch: string;
  files: NonNullable<Attempt['files']>;
  progress: Progress;
  signal?: AbortSignal;
};

// Use the exact submitted patch on a clean private snapshot. Never run the
// reviewed commands in the user's checkout or in a previously built tree.
export async function reviewCandidate({
  vault,
  session,
  attempt,
  plan,
  proof,
  patch,
  files,
  progress,
  signal,
}: Candidate) {
  signal?.throwIfAborted();
  const base = session.commit;
  const dir = safe(vault.dir(session.id), attempt.id);
  const target = join(dir, 'review-' + nonce());
  assertReview(vault.root, plan);
  const protectedPaths = [plan.checks, ...plan.inputs.map((input) => input.path)].map((x) =>
    x.replace(/^\.\//, '').toLowerCase(),
  );
  for (const path of Object.keys(files)) {
    if (protectedPaths.includes(path.toLowerCase()))
      throw new Error('Patch changes a reviewed check input. ' + path);
  }
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('Expected a new review checkout.');
  try {
    await copy(vault, session, target, progress, signal);
    signal?.throwIfAborted();
    git(target, ['apply', '--index', '--whitespace=nowarn', '-'], Buffer.from(patch));
    // Include only the artifacts that delivery will actually install.
    for (const artifact of attempt.artifacts ?? []) {
      if (!files[artifact] || files[artifact][0] !== null) throw new Error('Unverified build artifact.');
      copyFileSync(safe(proof, artifact), safe(target, artifact), constants.COPYFILE_EXCL);
      git(target, ['add', '-f', '--', artifact]);
    }
    const head = commit(target, 'Reviewed trial ' + attempt.id);
    if (base === head || git(target, ['rev-parse', 'HEAD^']).trim() !== base)
      throw new Error('Expected the original snapshot as the parent of the reviewed patch.');
    const verifyFiles = () => {
      assertReview(target, plan);
      for (const [path, [, digest]] of Object.entries(files))
        if (hash(readFileSync(safe(target, path))) !== digest)
          throw new Error('A project check changed submitted files.');
    };
    verifyFiles();
    const candidate = new Vault(target);
    const { check } = await runChecks(
      candidate,
      { checks: plan.checks, planHash: plan.planHash },
      signal,
      async (kind, args, label) => {
        const step = (text: string) => progress(label + ' · ' + text);
        step('Checking the submitted patch');
        if (kind === 'size') {
          const { analyzeSize } = await import('../size/index.js');
          return { action: 'size', size: await analyzeSize(candidate, args, step, signal) };
        }
        if (kind === 'leaks') {
          const { runLeaks } = await import('../leaks/index.js');
          return { action: 'leaks', leaks: await runLeaks(candidate, args, step, signal) };
        }
        // Even an absolute RAM limit must reject a patch which prints the wrong
        // answer. Use the paired workload's candidate samples for the limit.
        if (args.scenario) args.argv = (await import('../service/index.js')).serviceDriver(args.scenario);
        let pairedTiming: Timing | undefined;
        const regression = await runRegression(
          target,
          'guard',
          { ...args, base, head, graphics: needsGraphics(args) },
          step,
          signal,
          (t) => {
            pairedTiming = t;
          },
        );
        if (
          regression.baseline !== base ||
          regression.candidate !== head ||
          regression.comparisons.length !== 1 ||
          regression.comparisons[0]?.candidate !== head
        )
          throw new Error('A check compared unexpected revisions.');
        return { action: kind, regression, pairedTiming };
      },
    );
    signal?.throwIfAborted();
    verifyFiles();
    assertReview(vault.root, plan);
    if (!check) throw new Error('The project check report is missing.');
    return check;
  } finally {
    // The short-lived sibling of the proof contains no editor work.
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (info?.isDirectory() && !info.isSymbolicLink() && safe(vault.dir(session.id), attempt.id) === dir) {
      await rm(target, { recursive: true, force: true, maxRetries: 3 }).catch(() =>
        progress('Could not remove the temporary check copy.'),
      );
    }
  }
}
