import { lstatSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { hash } from '../system.js';
import { renderReview } from './report.js';
import { planReview } from './revisions.js';
import { review, type Review } from './review.js';

function destination(value: string) {
  const file = resolve(value);
  if (
    !value.trim() ||
    !statSync(dirname(file), { throwIfNoEntry: false })?.isDirectory() ||
    lstatSync(file, { throwIfNoEntry: false })
  )
    throw new Error('Choose a new --patch file in an existing folder. Existing files are never replaced.');
  return file;
}

export const exitFor = (status: Review['status']) =>
  ['preview', 'skipped', 'pass'].includes(status) ? 0 : 3;
export async function runPR(args: string[]) {
  const {
    values: f,
    positionals,
    tokens,
  } = parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    strict: true,
    options: {
      cwd: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      patch: { type: 'string' },
      markdown: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      compact: { type: 'boolean' },
      details: { type: 'boolean' },
    },
  });
  const names = tokens.flatMap((t) => (t.kind === 'option' ? [t.name] : []));
  if (
    positionals.length !== 1 ||
    positionals[0] !== 'pr' ||
    names.length !== new Set(names).size ||
    args.includes('--')
  )
    throw new Error('Use pr with one value per option. Workloads come from .github/fast-anything.json.');
  const json = f.json || f.compact;
  if (json && f.markdown) throw new Error('Choose Markdown or JSON output.');
  if (f.patch !== undefined && f['dry-run']) throw new Error('A dry run cannot produce a patch.');
  if (!f.base || !f.head) throw new Error('Choose --base REF and --head REF together.');
  const path = f.patch === undefined ? undefined : destination(f.patch);
  const refs = { base: f.base, head: f.head };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = AbortSignal.timeout(8 * 60 * 1000);
  const signal = AbortSignal.any([controller.signal, timeout]);
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const plan = await planReview(resolve(f.cwd ?? '.'), refs.base, refs.head, signal);
    const { report, diff } = await review(plan, signal, f['dry-run'], (message) => {
      if (!json && !f.markdown && process.stderr.isTTY) console.error('  · ' + message);
    });
    signal.throwIfAborted();
    if (report.suggestion?.status === 'verified') {
      if (!diff || hash(diff) !== report.suggestion.sha256)
        throw new Error('Review patch identity changed.');
      if (path) {
        writeFileSync(path, diff, { flag: 'wx', mode: 0o600 });
        report.suggestion.saved = true;
      }
    }
    for (const check of [...report.checks, ...(report.suggestion?.checks ?? [])])
      for (const row of check.rows) {
        if (!f.json || !f.details || f.compact) delete row.samples;
        if (f.compact) {
          delete row.low;
          delete row.high;
          delete row.noise;
        }
      }
    console.log(json ? JSON.stringify(report) : renderReview(report, !!f.markdown, !!f.details));
    return exitFor(report.status);
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Operation cancelled.');
    if (timeout.aborted)
      throw new Error('Review exceeded eight minutes. Reduce the workload or the run count.');
    throw error;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
