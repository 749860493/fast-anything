import {
  type Hot,
  type Scan,
  type Opportunity,
  type FocusContext,
  type Options,
  type Rewrite,
  type SymbolRef,
} from './model.js';
import { symbolId, protectedSource } from './meta.js';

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

// Stack totals overlap. Use only a region actually identified by the worker,
// never a wrapper's raw inclusive time. When the self samples are dispersed
// across many helpers the enclosing algorithm can be the best place to edit.
function shareOf(scan: Scan, h: Hot) {
  const issue = issueFor(scan, h);
  if (
    issue?.kind === 'hot-compute' &&
    h.sampled !== false &&
    issue.share >= 0.2 &&
    issue.share > h.share &&
    h.total > h.self &&
    issue.targets.length === 1 &&
    !scan.hot.some((child) => child !== h && child.known && child.share * 2 >= issue.share)
  )
    return issue.share;
  return issue && waits.has(issue.kind) ? Math.max(h.share, issue.share) : h.share;
}
// An allocation can be large even if the operation takes very little time.
// Prefer edits that remove storage to indexes and caches that add it. This
// ranks candidates only. A peak reduction still needs the worker's proof.
const storageEdits = new Set([
  'token-pass',
  'stream-sum',
  'split-count',
  'split-suffix',
  'split-prefix',
  'split-remainder',
  'parse-pairs',
  'first-by-sort',
  'group-bucket',
  'loop-append',
  'loop-assign',
  'reduce-append',
  'reduce-assign',
  'python-range',
  'python-append',
  'python-split-count',
  'python-split-edge',
]);
export const savesStorage = (rule?: Rewrite) => !!rule && storageEdits.has(rule.id);

export function allocationBytes(scan: Scan, h: Hot) {
  const n = factsFor(scan, h)?.allocation?.bytes;
  return n && Number.isFinite(n) && n > 0 ? n : 0;
}

function storageCandidate(scan: Scan, h: Hot) {
  return (
    !!h.rewrites?.some(savesStorage) &&
    !waits.has(issueFor(scan, h)?.kind ?? '') &&
    (h.self > 0 || (h.calls ?? 0) > 0 || allocationBytes(scan, h) > 0)
  );
}

export function priorities(
  scan: Scan,
  options: Pick<Options, 'goal' | 'strategy' | 'target' | 'mode'> = {},
) {
  const memory =
    options.goal === 'memory' && !options.strategy && !options.target && options.mode !== 'port';
  // When the same address names several functions, memory samples cannot
  // tell us which one owns the allocation. Never infer a target from it.
  const counts = new Map<string, number>();
  if (memory)
    for (const h of scan.hot) {
      const key = symbolId(h.symbol);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  const ranked = scan.hot.filter(
    (h) =>
      h.known &&
      !/^[<(]/.test(h.symbol.name) &&
      !protectedSource(h.symbol.file) &&
      (!memory || counts.get(symbolId(h.symbol)) === 1),
  );
  const measured = ranked.filter(
    (h) => h.self > 0 || h.calls || shareOf(scan, h) > 0 || (memory && allocationBytes(scan, h) > 0),
  );
  return (measured.length ? measured : ranked)
    .map((h) => ({
      h,
      share: shareOf(scan, h),
      storage: Number(memory && storageCandidate(scan, h)),
      bytes: memory ? allocationBytes(scan, h) : 0,
    }))
    .sort((a, b) => b.storage - a.storage || b.bytes - a.bytes || b.share - a.share || b.h.self - a.h.self)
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
  if (o.goal === 'memory' && !o.strategy) {
    const lean = ranked.find((h) => storageCandidate(scan, h));
    if (lean) return lean;
  }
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
// A fast inner call is sometimes the wrong scale for an edit. Use measured
// caller→callee edges and resolved source sites, never the sum of stack times.
// The denominator comes from the same profile as the self sample. An
// uninstrumented run and a profiled run need not have the same duration.
function operationFor(scan: Scan, h: Hot, issue: ReturnType<typeof issueFor>): Opportunity['operation'] {
  if (
    scan.level === 'workload' ||
    !h.known ||
    h.sampled === false ||
    h.self <= 0 ||
    h.share <= 0 ||
    Object.values(scan.stdoutChecks ?? {}).includes(false) ||
    (issue && issue.kind !== 'hot-compute') ||
    protectedSource(h.symbol.file)
  )
    return;
  const f = factsFor(scan, h);
  if (!f?.callees.length || f.io.length || f.async) return;
  const profile = h.self / h.share,
    fraction = h.total / profile;
  if (!Number.isFinite(fraction) || fraction < 0.25 || fraction > 1.000001 || h.total < h.self) return;
  // A thin wrapper can contain the entire profile. Promote it only when the
  // profiler also identified it as a dominant computation.
  if (h.share < 0.05 && shareOf(scan, h) < 0.2) return;
  const callee = f.callees
    .filter(
      (row) =>
        Number.isFinite(row.seconds) &&
        row.seconds > 0 &&
        row.seconds <= h.total &&
        symbolId(row.symbol) !== symbolId(h.runtime ?? h.symbol) &&
        !protectedSource(row.symbol.file) &&
        !/^[(<]/.test(row.symbol.name),
    )
    .sort((a, b) => b.seconds - a.seconds)[0];
  if (!callee || callee.seconds / profile < 0.05) return;
  const calls = f.sites.filter((s) => s.target === symbolId(callee.symbol));
  const site = calls.length === 1 ? { line: calls[0]!.line, loopDepth: calls[0]!.loopDepth } : undefined;
  const name = callee.symbol.name;
  const location = site ? ' at line ' + site.line : '';
  const nested = site && site.loopDepth >= 2;
  const experiment = nested
    ? 'Check which pairs can affect the result before calling ' +
      name +
      location +
      '. Try skipping impossible pairs or visiting only matches.'
    : 'Trace the work passed to ' +
      name +
      location +
      '. Check for repeated passes and see whether one traversal can produce all required results.';
  const validation = nested
    ? 'Compare every result, including missing matches, ordering, ties, offsets and boundary cases.'
    : 'Check order, repeated items, empty inputs and shared state. Compare the complete output and peak memory.';
  return {
    profileShare: Math.min(fraction, 1),
    callee: callee.symbol,
    calleeShare: Math.min(callee.seconds / profile, 1),
    site,
    experiment,
    validation,
  };
}

export function opportunity(scan: Scan, h: Hot): Opportunity {
  const facts = factsFor(scan, h);
  const issue = issueFor(scan, h);
  const pattern = facts?.patterns.find((p) => Object.hasOwn(guidance, p.kind));
  const rewrite = !waits.has(issue?.kind ?? '') ? h.rewrites?.[0] : undefined;
  const specific = issue && !['hot-compute', 'repeated-call'].includes(issue.kind) ? issue : undefined;
  const kind = specific?.kind ?? pattern?.kind ?? issue?.kind ?? 'hot-compute';
  const share = shareOf(scan, h);
  const operation = operationFor(scan, h, issue);
  const base = h.sampled === false ? 'No CPU samples' : pct(h.share) + ' self time';
  const evidence = [base];
  if (operation) {
    evidence.unshift(pct(operation.profileShare) + ' of samples including callees');
    evidence.push(pct(operation.calleeShare) + ' through ' + operation.callee.name);
  } else if (issue?.kind === 'hot-compute' && share > h.share)
    evidence.unshift(pct(share) + ' in this operation including the functions it calls');
  if (specific && waits.has(kind)) evidence.push(pct(issue!.share) + ' in the measured wait pattern');
  else if (pattern && !specific)
    evidence.push(pattern.kind.replaceAll('-', ' ') + ' at line ' + pattern.line);
  if (h.calls)
    evidence.push(
      label(h.calls) +
        (h.calls === 1 ? ' call' : ' calls') +
        (h.distinct
          ? ' · ~' +
            label(h.distinct) +
            (h.distinct === 1 ? ' distinct argument set' : ' distinct argument sets')
          : ''),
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
    operation,
    kind,
    share,
    selfShare: h.share,
    evidence: evidence.join(' · '),
    suggestion:
      !specific && rewrite
        ? rewrite.reason
        : operation
          ? operation.experiment
          : issue?.kind === 'hot-compute' && share > h.share
            ? 'Trace the work below ' +
              h.symbol.name +
              '. Look for repeated passes over the same data before changing a single helper.'
            : suggestion,
    caution: operation && !specific && !pattern ? operation.validation : caution,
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
  if (scan.callReplay && symbolId(scan.callReplay.target) === symbolId(h.symbol))
    constraints.push(
      scan.callReplay.adapter === 'command'
        ? 'Command replay compares stdout for each input. Check external effects with project tests.'
        : 'Function replay checks return values and arguments after each call. Check external effects and exceptions with project tests.',
    );
  else if (scan.level !== 'replay')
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
    ...(c.opportunity.operation
      ? [
          'Use the measured call path to choose the scale of this edit. The percentages overlap and do not predict savings.',
          ...[c.opportunity.operation.experiment, c.opportunity.operation.validation].filter(
            (note) => note !== c.opportunity.suggestion && note !== c.opportunity.caution,
          ),
        ]
      : []),
    ...(list('callers') ? ['Sampled callers · ' + list('callers')] : []),
    ...(list('callees') ? ['Sampled callees · ' + list('callees')] : []),
    ...(deps ? ['Resolved source calls · ' + deps] : []),
    ...(c.checks.length ? ['Project checks · ' + c.checks.join(', ')] : []),
    ...c.constraints,
  ];
}
