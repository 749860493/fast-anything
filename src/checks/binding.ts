import { isDeepStrictEqual } from 'node:util';
import type { Attempt, ReviewPlan, Session, Result } from '../model.js';

// An existing session can add a plan after scanning, but cannot silently
// forget a previously pinned plan or change the file name on resume.
export function consistentReview(s: Session) {
  const { request, reviewPlan, search } = s;
  if (search?.reviewPlan && !isDeepStrictEqual(search.reviewPlan, reviewPlan)) return false;
  if (request?.checks === undefined && request?.planHash === undefined) return true;
  const path = (s: string) => s.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  return (
    !!reviewPlan &&
    typeof request.checks === 'string' &&
    typeof reviewPlan.checks === 'string' &&
    path(request.checks) === path(reviewPlan.checks) &&
    request.planHash === reviewPlan.planHash
  );
}

function passingCounts(counts: Result['testCounts']) {
  return (
    counts === undefined ||
    (!!counts &&
      typeof counts.runner === 'string' &&
      !!counts.runner &&
      Number.isSafeInteger(counts.before) &&
      counts.before >= 0 &&
      counts.after !== null &&
      Number.isSafeInteger(counts.after) &&
      counts.after >= counts.before)
  );
}

// A partial run, a preview, a stale plan, or a summary missing individual
// results cannot qualify a patch. Recheck this on every load, including apply.
export function passedReview(plan: ReviewPlan | undefined, a: Attempt) {
  if (!passingCounts(a.result?.testCounts)) return false;
  const report = a.result?.suite;
  if (!plan) return !a.reviewPlan && !report;
  return !!(
    isDeepStrictEqual(plan, a.reviewPlan) &&
    report &&
    report.status === 'pass' &&
    report.exitCode === 0 &&
    report.only === undefined &&
    report.path === plan.checks &&
    report.planHash === plan.planHash &&
    /^[a-f0-9]{64}$/.test(plan.planHash) &&
    Array.isArray(plan.steps) &&
    plan.steps.length > 0 &&
    Array.isArray(report.results) &&
    report.results.length === plan.steps.length &&
    plan.steps.every(({ id, kind }, i) => {
      const row = report.results[i];
      return row?.id === id && row.kind === kind && row.status === 'pass' && passingCounts(row.testCounts);
    })
  );
}
