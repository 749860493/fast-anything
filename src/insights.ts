import {
  symbolId,
  type Hot,
  type Scan,
  type Opportunity,
  type FocusContext,
  type Options,
  type SymbolRef,
} from './model.js';
import { protectedSource } from './languages.js';

const waits = new Set(['n-plus-one', 'sequential-waits', 'repeated-io']);
const pct = (n: number) => (n * 100).toFixed(1) + '%';
const label = (n: number) => n.toLocaleString('en-US');
export const factsFor = (scan: Scan, h: Hot) => scan.links?.[symbolId(h.runtime ?? h.symbol)];
const matches = (h: Hot, t: SymbolRef) => symbolId(h.symbol) === symbolId(t);
export function outputWarnings(scan: Scan) {
  const compared = scan.stdoutChecks ?? {};
  const warnings: string[] = [];
  if (compared.baseline === false)
    warnings.push(
      'The original command produced different output across runs. Choose a repeatable result.',
    );
  if (compared.profile === false)
    warnings.push('Output changed during profiling. Check that the run followed the same code path.');
  if (compared.census === false)
    warnings.push('Output changed while counting calls. Those counts were discarded.');
  const policy = scan.stdoutPolicy;
  if (policy?.mode === 'ignore')
    warnings.push('Standard output is ignored by fast.toml. Review the other checks.');
  if (policy?.mode === 'filtered')
    warnings.push(
      'Standard output excludes lines matching ' +
        policy.patterns +
        (policy.patterns === 1 ? ' pattern' : ' patterns') +
        ' in fast.toml.',
    );
  return warnings;
}
export function cacheable(scan: Scan, h: Hot) {
  return (
    !!h.pure &&
    !scan.quick &&
    !!h.distinct &&
    !Object.values(scan.stdoutChecks ?? {}).includes(false) &&
    !factsFor(scan, h)?.effects.length &&
    !scan.issues.some(
      (f) => f.kind === 'repeated-call' && f.targets.some((t) => matches(h, t)) && f.blockers?.length,
    )
  );
}
export function issueFor(scan: Scan, h: Hot) {
  const relevant = scan.issues.filter((f) => f.targets.some((t) => matches(h, t)));
  return (
    relevant.find((f) => waits.has(f.kind)) ??
    relevant.find((f) => f.kind !== 'hot-compute' && f.kind !== 'repeated-call') ??
    relevant.find((f) => f.kind === 'repeated-call' && cacheable(scan, h)) ??
    relevant.find((f) => f.kind === 'hot-compute')
  );
}

// Stack totals overlap. A cold wrapper does not own its children's CPU time.
// Waiting on many requests is the exception: the caller controls their order.
function shareOf(scan: Scan, h: Hot) {
  const issue = issueFor(scan, h);
  return issue && waits.has(issue.kind) ? Math.max(h.share, issue.share) : h.share;
}
export function priorities(scan: Scan) {
  const ranked = scan.hot.filter(
    (h) => h.known && !/^[<(]/.test(h.symbol.name) && !protectedSource(h.symbol.file),
  );
  const measured = ranked.filter((h) => h.self > 0 || h.calls || shareOf(scan, h) > 0);
  return (measured.length ? measured : ranked)
    .map((h) => ({ h, share: shareOf(scan, h) }))
    .sort((a, b) => b.share - a.share || b.h.self - a.h.self)
    .map((row) => row.h);
}
// A runtime may inline a function into its caller: the samples then land on the caller, often the
// module's own top-level code. A CPU cost that the scan located inside this function counts for it.
function locatedShare(scan: Scan, h: Hot) {
  let share = h.share;
  for (const issue of scan.issues) {
    if (issue.kind !== 'hot-compute') continue;
    for (const at of issue.locations ?? []) {
      if (at.file !== h.symbol.file || at.line < h.symbol.line) continue;
      const nearer = scan.hot.some(
        (o) =>
          o !== h && o.symbol.file === at.file && o.symbol.line > h.symbol.line && o.symbol.line <= at.line,
      );
      if (!nearer) share = Math.max(share, issue.share);
    }
  }
  return share;
}
// Time sampled in code that is no function of the map: a module's own top-level lines, an anonymous
// frame. When a runtime inlines the functions called from there, their time is counted here.
function unplacedShare(scan: Scan) {
  let share = 0;
  for (const h of scan.hot) if (!h.known && /^[<(]/.test(h.symbol.name)) share += h.share;
  return share;
}
export function builtIn(scan: Scan, ranked: Hot[], o: Options = {}) {
  const lead = ranked[0];
  if (!lead || o.focus || o.mode === 'port' || o.target || (o.agent && !o.bundle)) return;
  const local = ranked.find((h) => h.rewrites?.some((r) => !o.strategy || r.strategy === o.strategy));
  if (!local || o.bundle || o.strategy) return local;
  if (waits.has(issueFor(scan, lead)?.kind ?? '')) return;
  if (local === lead) return local;
  // A local edit needs enough measured headroom to warrant a trial. Keep
  // explicit selections available regardless of estimated impact.
  const goal = o.gain ?? scan.gain ?? 0.03;
  const share = locatedShare(scan, local);
  if (share >= goal && share * 2 >= shareOf(scan, lead)) return local;
  // More of the run sits in unplaced code than in any function: the ranking cannot tell which function
  // costs the most. A function that ran and has a concrete edit is then the better thing to try, and
  // the trial's own timing decides.
  const unplaced = unplacedShare(scan);
  if (unplaced >= goal && unplaced > shareOf(scan, lead) && (local.self > 0 || local.calls)) return local;
  return;
}

export function costName(kind: string) {
  const names: Record<string, string> = {
    'n-plus-one': 'N+1 requests',
    'sequential-waits': 'Serial waits',
    'repeated-io': 'Repeated I/O',
    'memory-churn': 'Allocations',
    'hot-compute': 'CPU time',
    'repeated-call': 'Repeated inputs',
    'slow-startup': 'Startup',
    'library-hotspot': 'Library call',
    'linear-search-in-loop': 'Repeated search',
    'string-concat-in-loop': 'String building',
    'await-in-loop': 'Await inside a loop',
    'io-in-loop': 'I/O inside a loop',
    workload: 'Whole command',
  };
  return names[kind] ?? (kind.charAt(0).toUpperCase() + kind.slice(1)).replaceAll('-', ' ');
}

const guidance: Record<string, [string, string]> = {
  'n-plus-one': [
    'Collect the lookup keys, fetch a batch and map results back to the original order.',
    'Check duplicate keys, missing rows, transaction boundaries and query counts.',
  ],
  'repeated-io': [
    'Reuse identical reads within one request, or batch related reads.',
    'Check freshness, permissions, retries and write ordering before reusing data.',
  ],
  'sequential-waits': [
    'Identify independent waits and test a small concurrency limit.',
    'Keep dependent operations in order. Check backpressure, cancellation and partial failures.',
  ],
  'memory-churn': [
    'Find the largest temporary collections. Fuse passes or reuse a private buffer.',
    'Compare peak memory and allocations. Check ownership and retained references.',
  ],
  'repeated-call': [
    'Try per-operation reuse with a key that covers every input.',
    'Check mutation, invalidation, bounded memory and whether equal results must be distinct objects.',
  ],
  serialization: [
    'Avoid intermediate encodings and compare a batched or streaming conversion.',
    'Check byte order, escaping, malformed inputs and output equivalence.',
  ],
  'slow-startup': [
    'Defer optional imports until first use and time both startup and that first request.',
    'Preserve initialization order, errors and side effects.',
  ],
  'library-hotspot': [
    'Reduce the number of calls across the library boundary, or compare its bulk API.',
    'Check dependency versions and behavior on invalid inputs.',
  ],
  'slow-tests': [
    'Share expensive immutable setup where isolation permits.',
    'Rerun the affected tests individually and in a different order.',
  ],
  'nested-loop': [
    'Check whether both loops traverse related collections. Try indexing the inner one once.',
    'Compare duplicate matches, stable order and the memory cost of the index.',
  ],
  'linear-search-in-loop': [
    'Build a lookup once outside the loop and reuse it across iterations.',
    'Preserve equality rules, missing entries, first matches and changes during iteration.',
  ],
  'sort-in-loop': [
    'Move invariant sorting outside the loop or maintain the required order incrementally.',
    'Check equal keys, comparator side effects and mutation of the original collection.',
  ],
  'regex-compile-in-loop': [
    'Compile an invariant pattern once within the parent operation.',
    'Preserve flags, match state and when invalid expressions throw.',
  ],
  'deep-copy-in-loop': [
    'Copy only the fields that change, or construct the final value in one pass.',
    'Check aliasing and whether callers can observe later mutations.',
  ],
  'serialize-in-loop': [
    'Move invariant encoding out of the loop or encode a batch once.',
    'Compare output ordering, error handling and special values.',
  ],
  'queue-on-array-in-loop': [
    'Test a cursor or deque for repeated operations at the front of the collection.',
    'Check memory retention, empty reads and whether the array escapes.',
  ],
  'string-concat-in-loop': [
    'Compare accumulating pieces and joining once for large inputs.',
    'Measure short and long inputs and check coercion and empty output.',
  ],
  'recursion-without-memo': [
    'Check for overlapping subproblems and test a local table or iterative solution.',
    'Verify the base cases, recursion order and memory bound.',
  ],
  'await-in-loop': [
    'Trace data dependencies between iterations before trying bounded parallel work.',
    'An await in a loop alone is no evidence that iterations are independent.',
  ],
  'io-in-loop': [
    'Measure the calls made per item and test batching if the reads are independent.',
    'A loop alone cannot establish an N+1 problem. Check write order and missing results.',
  ],
};
export function opportunity(scan: Scan, h: Hot): Opportunity {
  const facts = factsFor(scan, h);
  const issue = issueFor(scan, h);
  const pattern = facts?.patterns.find((p) => Object.hasOwn(guidance, p.kind));
  const rewrite = !waits.has(issue?.kind ?? '') ? h.rewrites?.[0] : undefined;
  const specific = issue && !['hot-compute', 'repeated-call'].includes(issue.kind) ? issue : undefined;
  const kind = specific?.kind ?? pattern?.kind ?? issue?.kind ?? 'hot-compute';
  const share = shareOf(scan, h);
  const base = h.sampled === false ? 'No CPU samples' : pct(h.share) + ' self time';
  const evidence = [base];
  if (specific && waits.has(kind)) evidence.push(pct(issue!.share) + ' in the measured wait pattern');
  else if (pattern && !specific)
    evidence.push(pattern.kind.replaceAll('-', ' ') + ' at line ' + pattern.line);
  if (h.calls)
    evidence.push(
      label(h.calls) +
        ' calls' +
        (h.distinct ? ' · ~' + label(h.distinct) + ' distinct argument sets' : ''),
    );
  if (facts?.allocation) evidence.push(label(facts.allocation.bytes) + ' bytes attributed');
  const op = facts?.io[0];
  if (op)
    evidence.push(
      label(op.count) + ' ' + op.kind + ' operations · ' + Math.round(op.seconds * 1000) + ' ms',
    );
  const site = facts?.sites.find((s) => s.loopDepth);
  const timer =
    kind === 'sequential-waits' && !!facts?.io.length && facts.io.every((op) => op.kind === 'sleep');
  const [suggestion, caution] = timer
    ? [
        'Check why each iteration waits. Overlap only independent work if the delay is incidental.',
        'Keep deliberate pacing, backoff and rate limits. Preserve cancellation and completion order.',
      ]
    : (guidance[kind] ?? [
        site
          ? 'Check whether ' + site.name + ' at line ' + site.line + ' can run less often inside the loop.'
          : 'Trace the work in ' +
            h.symbol.name +
            ' and compare the number of passes on small and large inputs.',
        'Compare outputs and side effects on empty, repeated and boundary inputs.',
      ]);
  return {
    focus: h.symbol,
    kind,
    share,
    selfShare: h.share,
    evidence: evidence.join(' · '),
    suggestion: !specific && rewrite ? rewrite.reason : suggestion,
    caution,
    rewrite,
  };
}
export function focusContext(scan: Scan, focus?: string): FocusContext {
  const ranked = priorities(scan);
  const rows = focus
    ? scan.hot.filter(
        (h) =>
          symbolId(h.symbol) === focus ||
          h.symbol.name === focus ||
          (scan.level === 'workload' && h.symbol.file === focus),
      )
    : ranked.slice(0, 1);
  const h = rows[0];
  if (rows.length !== 1 || !h?.known || protectedSource(h.symbol.file))
    throw new Error('Select one measured path::function from scan');
  const facts = factsFor(scan, h);
  const constraints = outputWarnings(scan);
  if (scan.quick)
    constraints.push(
      'Quick scan. Only sampled files were mapped. Run a full scan for argument counts and wider dependencies.',
    );
  if (scan.level !== 'replay')
    constraints.push(
      'Only the complete workload can be verified here. Check individual cases with project tests.',
    );
  if (h.runtime)
    constraints.push(
      'Edit the original source. Line numbers in the dependency evidence refer to the rebuilt runtime module.',
    );
  if (facts?.effects.length)
    constraints.push('Preserve observed behavior around ' + facts.effects.join(', ') + '.');
  if (scan.level === 'replay' && h.calls && h.distinct == null && !scan.quick)
    constraints.push('Only the call count is available. Input diversity could not be estimated.');
  if (h.distinct && h.calls && h.calls > h.distinct * 3 && !cacheable(scan, h))
    constraints.push(
      'Repeated arguments alone do not justify caching. Check receiver state, shared data and side effects.',
    );
  const checks = scan.checks ?? [scan.built ? 'build' : '', scan.tests ? 'test' : ''].filter(Boolean);
  if (!checks.includes('test'))
    constraints.push(
      'No project test command is configured. Add a representative check before relying on this result.',
    );
  const scope = scan.level === 'workload';
  const selected = opportunity(scan, h);
  if (scope)
    Object.assign(selected, {
      kind: 'workload',
      evidence: 'File selected for a whole-command comparison.',
      suggestion: 'Locate the cost inside this file before changing it.',
    });
  return {
    level: scan.level,
    quick: !!scan.quick,
    opportunity: selected,
    measured:
      scope || h.sampled === false
        ? null
        : { self: h.self, total: h.total, calls: h.calls, distinct: h.distinct },
    runtime: h.runtime,
    facts,
    checks,
    constraints,
    alternatives: scope
      ? []
      : ranked
          .filter((x) => x !== h)
          .slice(0, 3)
          .map((x) => opportunity(scan, x)),
  };
}
export function briefContext(scan: Scan, focus: SymbolRef) {
  const h = scan.hot.find((h) => matches(h, focus));
  if (!h || !h.known || protectedSource(focus.file) || scan.level === 'workload') return [];
  const c = focusContext(scan, symbolId(focus)),
    f = c.facts;
  const list = (key: 'callers' | 'callees') =>
    f?.[key]
      .slice(0, 3)
      .map((x) => symbolId(x.symbol))
      .join(', ');
  const deps = f?.sites
    .filter((s) => s.target)
    .slice(0, 5)
    .map((s) => s.target)
    .join(', ');
  return [
    c.opportunity.evidence,
    c.opportunity.suggestion,
    c.opportunity.caution,
    ...(list('callers') ? ['Sampled callers · ' + list('callers')] : []),
    ...(list('callees') ? ['Sampled callees · ' + list('callees')] : []),
    ...(deps ? ['Resolved source calls · ' + deps] : []),
    ...(c.checks.length ? ['Project checks · ' + c.checks.join(', ')] : []),
    ...c.constraints,
  ];
}
