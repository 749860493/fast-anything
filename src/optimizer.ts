import { allocationBytes, priorities, savesStorage } from './insights.js';
import {
  symbolId,
  type Attempt,
  type Choice,
  type Options,
  type Objective,
  type Plan,
  type Scan,
  type Search,
  type Session,
} from './model.js';
import { architecture } from './architecture.js';
import { consistentReview, passedReview } from './checks/binding.js';
import { tradeoffs } from './tradeoffs.js';
import { plan } from './planner.js';
import { caps, sameCaps, trialLimits } from './limits.js';

// A resumed run inherits the saved request. A new explicit scope or mode
// replaces the saved group and the strategy named for the previous scope.
export function resumeOptions(saved: Options, o: Options): Options {
  const out: Options = { ...saved, ...o, agent: o.agent };
  if (o.target && !o.mode) out.mode = 'port';
  if (o.mode && !o.target) delete out.target;
  if (o.focus || o.bundle || o.also || o.mode === 'port' || o.target) {
    out.also = o.also;
    out.bundle = o.bundle;
  }
  if (o.focus || o.bundle || o.also || o.mode || o.target) out.strategy = o.strategy;
  return out;
}

export type Experiment = { plan: Plan; choice: Choice };
export type Verified = Attempt & {
  result: { status: 'keep'; timing: NonNullable<NonNullable<Attempt['result']>['timing']> };
};

// The worker decides eligibility. Among verified reductions, prefer the
// strongest lower bound for the requested resource, then elapsed time.
export function eligible(s: Session) {
  if (!consistentReview(s)) return [];
  const desired = objective(s.objective ?? s.search ?? {});
  const { goal, slowdown } = desired;
  return s.attempts.filter((a): a is Verified => {
    const t = a.result?.timing;
    if ((s.comparison && !s.comparison.includes(a.id)) || a.result?.status !== 'keep' || !t) return false;
    if (t.recheck?.agrees === false) return false;
    if (!passedReview(s.reviewPlan, a)) return false;
    if (a.objective && (a.objective.goal !== goal || a.objective.slowdown !== slowdown)) return false;
    if (!sameCaps(desired, a.objective ?? {})) return false;
    const limits = trialLimits(desired, t);
    if (limits && (limits.status !== 'pass' || t.limits?.status !== 'pass')) return false;
    if (t.goal !== undefined && t.goal !== goal) return false;
    // Older sessions had no goal on the timing. New resource trials must
    // carry both the goal and its elapsed-time constraint.
    if (slowdown !== undefined && (t.goal !== undefined || s.objective))
      return t.goal === goal && t.maxSlowdown === slowdown;
    return true;
  });
}

export function rankedTradeoffs(s: Session, valid?: Verified[]) {
  const axes = s.objectives ?? s.search?.objectives;
  if (!axes) return;
  const out = tradeoffs(valid ?? eligible(s), axes);
  if (axes.length < 2 || axes[0] !== objective(s.objective ?? s.search ?? {}).goal) {
    delete out.preferred;
    delete out.rivals;
  }
  return out;
}

export function choose(s: Session) {
  const { goal } = objective(s.objective ?? s.search ?? {});
  const valid = eligible(s);
  const axes = s.objectives ?? s.search?.objectives;
  if (axes) {
    const preferred = rankedTradeoffs(s, valid)?.preferred;
    return preferred ? valid.find((a) => a.id === preferred) : undefined;
  }
  const low = (a: Verified) => a.result.timing.low;
  const memory = (a: Verified) => a.result.timing.memoryRatio ?? Infinity;
  if (goal !== 'speed' && goal !== 'balanced') {
    const benefit = (a: Verified) =>
      a.result.timing.resources?.[goal]?.low ??
      (goal === 'memory' && !a.result.timing.goal ? 1 / memory(a) : 0);
    return valid
      .filter((a) => (!a.result.timing.goal || a.result.timing.goal === goal) && benefit(a) > 0)
      .sort((a, b) => benefit(b) - benefit(a) || low(b) - low(a))[0];
  }
  if (goal === 'balanced') {
    const score = (a: Verified) => low(a) / Math.max(0.01, memory(a));
    return valid.sort((a, b) => score(b) - score(a) || low(b) - low(a))[0];
  }
  const ordered = valid.sort((a, b) => low(b) - low(a));
  const fastest = ordered[0];
  if (!fastest) return;
  if (fastest.choice.kind === 'local') return fastest;
  return ordered.find((a) => a.choice.kind === 'local' && a.result.timing.high >= low(fastest)) ?? fastest;
}

export function objective(o: Options): Objective {
  if (o.goal === 'size' || o.goal === 'cost')
    throw new Error('Use an artifact goal with optimize --artifact PATH.');
  return {
    goal: o.goal ?? 'speed',
    ...caps(o),
    ...(o.goal && o.goal !== 'speed' && o.goal !== 'balanced' ? { slowdown: o.slowdown ?? 0.05 } : {}),
  };
}
export function searchSettings(o: Options): Search {
  return {
    ...objective(o),
    budget: o.budget ?? 300,
    ...(o.objectives ? { objectives: o.objectives } : {}),
    ...(o.autonomous ? { autonomous: true } : {}),
    deep: !!(o.deep || o.autonomous),
    limit: o.limit ?? (o.deep || o.autonomous ? 6 : 3),
    available: 0,
    tried: 0,
    elapsed: 0,
    stop: 'running',
  };
}

function signature({ plan: p, choice: c }: Experiment) {
  const key = (name: string, rule?: Choice['rewrite']) => [name, rule?.id, rule?.line];
  return JSON.stringify([
    c.language,
    c.kind,
    c.rewrite ? '' : c.strategy,
    [
      key(symbolId(p.focus), c.rewrite),
      ...(p.additional ?? []).map((h) => key(symbolId(h.focus), h.rewrite)),
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
}

// The first plan respects explicit targets and scopes. Without a fixed scope,
// diversify across measured functions before trying second choices at one site.
export function experiments(scan: Scan, base: string, o: Options, first: Plan): Experiment[] {
  const queue: Experiment[] = [];
  const seen = new Set<string>();
  const add = (p: Plan, choice?: Choice) => {
    if (!choice || !choice.available || (o.strategy && choice.strategy !== o.strategy)) return;
    const entry = { plan: p, choice };
    const id = signature(entry);
    if (!seen.has(id)) {
      queue.push(entry);
      seen.add(id);
    }
  };
  const eligible = first.choices.filter((c) => c.available && (!o.strategy || c.strategy === o.strategy));
  const fixed = !!(
    o.focus ||
    o.also ||
    o.bundle ||
    o.target ||
    o.strategy ||
    (o.calls && scan.callReplay) ||
    first.mode === 'port'
  );
  if (fixed || o.agent) {
    const hasRule = eligible.some((choice) => choice.rewrite);
    for (const choice of eligible) {
      // A language port needs an explicit editor unless a built-in port exists.
      if (
        o.agent ||
        choice.rewrite ||
        (!hasRule && (choice.kind === 'port' || choice.strategy === 'algorithm'))
      )
        add(first, choice);
    }
    if (!queue.length) add(first, eligible[0]);
    return queue;
  }
  const candidates: Plan[] = [];
  const ranked = priorities(scan, o);
  for (const h of ranked) {
    const allocated = o.goal === 'memory' && allocationBytes(scan, h) > 0;
    if (
      !h.rewrites?.length ||
      (scan.level !== 'workload' && !(h.self > 0 || h.calls || h.share > 0 || allocated))
    )
      continue;
    const focus = symbolId(h.symbol);
    if (scan.hot.filter((other) => symbolId(other.symbol) === focus).length !== 1) continue;
    const p = plan(scan, base, { focus, mode: 'native', goal: o.goal });
    if (p.choices.some((c) => c.rewrite)) candidates.push(p);
    if (candidates.length >= (o.deep ? 8 : 3)) break;
  }
  // Existing non-JS recipes can also synthesize a change without AST metadata.
  const legacy = !/\.[cm]?[jt]sx?$/i.test(first.focus.file);
  const lean = o.goal === 'memory' ? candidates.filter((p) => savesStorage(p.choices[0]?.rewrite)) : [];
  // A standalone allocation may have no replayable calls. Keep its own
  // trial first and form bundles only from functions with measured calls.
  const group = (lean.length ? lean : candidates).filter((p) =>
    ranked.some((h) => h.symbol === p.focus && (h.self || h.calls)),
  );
  const primary = group[0];
  if (primary && primary === candidates[0] && group.length > 1 && scan.level === 'replay') {
    const others = group.slice(1, o.deep ? 8 : 3).map((p) => symbolId(p.focus));
    const joint = plan(scan, base, {
      mode: 'native',
      focus: symbolId(primary.focus),
      also: others,
      goal: o.goal,
    });
    add(
      joint,
      joint.choices.find((c) => c.rewrite),
    );
  }
  for (const p of candidates)
    add(
      p,
      p.choices.find((c) => c.rewrite),
    );
  for (const p of candidates) for (const c of p.choices) if (c.rewrite) add(p, c);
  if (legacy && !queue.length) {
    for (const choice of eligible)
      if (choice.kind === 'port' || choice.strategy === 'algorithm') add(first, choice);
  }
  if (!queue.length) add(first, eligible[0]);
  return queue;
}

// An explicit edit request must keep its exact scope, even after a failure.
export function flexible(o: Options, first: Plan) {
  return (
    !o.agent &&
    !o.focus &&
    !o.also &&
    !o.target &&
    !o.bundle &&
    !o.calls &&
    !o.strategy &&
    first.mode !== 'port'
  );
}

// For a failed automatic bundle, try two smaller disjoint groups before
// exhausting the budget on one function at a time. Never split a manual edit.
// Every half is reconstructed from the already eligible singleton plans.
export function splitTrial(trial: Experiment, pending: Experiment[], tried: Experiment[]): Experiment[] {
  const members = [
    { focus: trial.plan.focus, rewrite: trial.choice.rewrite },
    ...(trial.plan.additional ?? []),
  ];
  if (members.length < 3 || !members.every((m) => m.rewrite) || trial.choice.kind !== 'local') return [];
  const singles: Experiment[] = [];
  for (const m of members) {
    const original = pending.find(
      (t) =>
        t.choice.kind === 'local' &&
        t.choice.available &&
        !t.plan.additional?.length &&
        symbolId(t.plan.focus) === symbolId(m.focus) &&
        t.plan.focus.line === m.focus.line &&
        t.choice.rewrite?.id === m.rewrite!.id &&
        t.choice.rewrite?.line === m.rewrite!.line,
    );
    if (!original) return [];
    singles.push(original);
  }
  const mid = Math.ceil(members.length / 2);
  const added: Experiment[] = [];
  for (const [start, end] of [
    [0, mid],
    [mid, members.length],
  ] as const) {
    if (end - start < 2) continue;
    const { plan: single, choice } = singles[start]!;
    const half = { plan: { ...single, additional: members.slice(start + 1, end) }, choice };
    if (![...pending, ...tried, ...added].some((e) => signature(e) === signature(half))) added.push(half);
  }
  return added;
}

// Pick a measured, editable boundary for the hand-off. A suggestion provides
// context only. The draft stays limited to the exact selected files.
export function editorExperiment(
  scan: Scan,
  base: string,
  o: Options,
  first: Plan,
): Experiment | undefined {
  const pick = (p: Plan) => {
    const choices = p.choices.filter((c) => c.available && (!o.strategy || c.strategy === o.strategy));
    const choice =
      choices.find((c) => c.kind === 'local' && !c.rewrite) ??
      choices.find((c) => c.kind === 'local') ??
      choices[0];
    if (choice) return { plan: p, choice };
  };
  if (flexible(o, first) && scan.level === 'replay' && !scan.callReplay) {
    for (const hint of architecture(scan)?.opportunities ?? []) {
      if (hint.basis !== 'sampled') continue;
      try {
        const entry = pick(plan(scan, base, { mode: 'native', focus: symbolId(hint.focus), goal: o.goal }));
        if (entry) return entry;
      } catch {
        // Non-unique symbols cannot define a safe editing scope.
      }
    }
  }
  return pick(first);
}

// A broad bundle may fail because one function cannot be recorded, or because
// one edit changes behavior. Re-test a subset of proven edits on a fresh copy.
export function recombine(attempts: Attempt[], tried: Experiment[]): Experiment | undefined {
  const winners = attempts
    .filter(
      (a) =>
        a.implementation === 'builtin' &&
        !a.additional?.length &&
        a.choice.rewrite &&
        a.result?.status === 'keep' &&
        passedReview(a.reviewPlan, a) &&
        a.result.timing,
    )
    .sort((a, b) => {
      const score = (item: Attempt) => {
        const t = item.result!.timing!;
        return t.goal && t.goal !== 'speed' && t.goal !== 'balanced'
          ? (t.resources?.[t.goal]?.low ?? 0)
          : t.low;
      };
      return score(b) - score(a);
    });
  const byFocus = new Map<string, Attempt>();
  for (const item of winners) {
    const key = symbolId(item.focus);
    if (!byFocus.has(key)) byFocus.set(key, item);
  }
  const [lead, ...rest] = [...byFocus.values()].slice(0, 8);
  if (!lead || !rest.length) return;
  const parent = tried.find(
    (t) => symbolId(t.plan.focus) === symbolId(lead.focus) && !t.plan.additional?.length,
  );
  if (!parent) return;
  const combined: Experiment = {
    choice: lead.choice,
    plan: {
      ...parent.plan,
      additional: rest.map((a) => ({ focus: a.focus, runtime: a.runtime, rewrite: a.choice.rewrite })),
    },
  };
  if (!tried.some((t) => signature(t) === signature(combined))) return combined;
}
