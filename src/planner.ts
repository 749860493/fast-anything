import { architectureBrief } from './architecture.js';
import { existsSync, readFileSync } from 'node:fs';
import { executableLookup } from './toolchains.js';
import { join } from 'node:path';
import { language, sourceFocus, coverage, manualTarget, protectedSource } from './languages.js';
import { z } from 'zod';
import {
  symbolId,
  type Choice,
  type Options,
  type Plan,
  type Scan,
  type Session,
  type Attempt,
  type ExtraTarget,
} from './model.js';
import {
  briefContext,
  builtIn,
  cacheable,
  issueFor,
  opportunity,
  outputWarnings,
  priorities,
  savesStorage,
} from './insights.js';
import { read } from './system.js';

const targetSchema = z.strictObject({
  language: z.string().regex(/^[a-z][a-z0-9+-]*$/),
  tool: z.string().regex(/^[\w+.-]+$/),
  extension: z.string().regex(/^\w+$/),
  reason: z.string().min(1).max(400),
  manual: z.boolean().optional(),
});
export type Target = z.infer<typeof targetSchema>;
export function targets(base: string): Target[] {
  const defaults = [
    {
      language: 'cpp',
      tool: 'clang++',
      extension: 'cpp',
      reason: 'Contiguous numeric data and a C ABI. Check integer widths, ownership and compiler flags.',
    },
    {
      language: 'rust',
      tool: 'rustc',
      extension: 'rs',
      reason:
        'Useful for parsing or parallel CPU loops with explicit ownership. Account for copies at the boundary.',
    },
    {
      language: 'zig',
      tool: 'zig',
      extension: 'zig',
      reason: 'Small C ABI library with explicit allocation. Check platform and compiler support.',
    },
    {
      language: 'go',
      tool: 'go',
      extension: 'go',
      reason:
        'Consider a batched operation with an existing Go runtime. Include cgo and initialization in the timing.',
    },
  ];
  defaults.push(
    ...[
      ['c', 'clang', 'c', 'Small portable C interface. Validate ownership and bounds.'],
      ['fortran', 'gfortran', 'f90', 'Dense numerical kernels. Include layout conversion costs.'],
      ['swift', 'swiftc', 'swift', 'Useful for existing Swift clients and native Apple APIs.'],
      ['cuda', 'nvcc', 'cu', 'GPU compute for large data-parallel batches. Include transfers.'],
      ['csharp', 'dotnet', 'cs', 'Use existing .NET libraries or a Native AOT boundary.'],
      ['java', 'javac', 'java', 'Reuse JVM tooling and libraries where there is an existing JVM.'],
      ['kotlin', 'kotlinc', 'kt', 'Consider JVM interop or a Kotlin host.'],
      ['wasm', 'wat2wasm', 'wat', 'Portable computation with explicit memory and serialization costs.'],
    ].map(([language, tool, extension, reason]) => ({
      language: language!,
      tool: tool!,
      extension: extension!,
      reason: reason!,
    })),
  );
  const extra = coverage.sources
    .filter((lang) => !defaults.some((t) => t.language === lang))
    .map((lang) => manualTarget(lang));
  const path = join(base, 'fast-targets.json');
  if (!existsSync(path)) return [...defaults, ...extra];
  const additional = z.array(targetSchema).max(32).parse(read(path));
  return [
    ...additional,
    ...[...defaults, ...extra].filter((t) => !additional.some((x) => x.language === t.language)),
  ];
}

const advice: Record<string, string> = {
  algorithm: 'Reduce repeated work using a better data structure or a closed form.',
  cache: 'Reuse repeated results only when inputs and invalidation make it safe.',
  'batch-io': 'Combine repeated lookups. Preserve ordering, missing rows and write semantics.',
  concurrency: 'Overlap independent waits with a bounded limit. Preserve failure order.',
  startup: 'Defer expensive initialization until the first use.',
  memory: 'Reduce intermediate allocations without changing observable mutation.',
  'swap-dependency': 'Prefer an existing optimized library with equivalent semantics.',
  'test-speed': 'Share immutable setup while preserving test isolation.',
};
export function plan(
  scan: Scan,
  base: string,
  o: Options,
  installed?: Record<string, string | null>,
): Plan {
  if (o.mode === 'native' && o.target) throw new Error('Choose either --native or --target');
  const group = o.bundle || !!o.also?.length;
  if (group && (o.target || o.mode === 'port' || scan.level !== 'replay'))
    throw new Error('Multiple functions require a same-language session with call replay.');
  if (o.bundle && o.also)
    throw new Error('Use --bundle for automatic selection or --also to name the functions.');
  if (o.also && !o.focus) throw new Error('Select the first function with --focus before adding --also.');
  const mode = group ? 'native' : o.target ? 'port' : (o.mode ?? 'auto');
  const ranked = priorities(scan, o);
  const memory = o.goal === 'memory' && !o.strategy && mode !== 'port';
  const lead = ranked[0]?.symbol;
  const local = builtIn(scan, ranked, { ...o, mode });
  const replay = scan.callReplay?.target;
  const wanted =
    o.focus ??
    (replay && (o.calls || scan.level === 'workload')
      ? symbolId(replay)
      : local
        ? symbolId(local.symbol)
        : lead
          ? symbolId(lead)
          : undefined);
  const matches = scan.hot.filter(
    (h) =>
      symbolId(h.symbol) === wanted ||
      h.symbol.name === wanted ||
      (scan.level === 'workload' && h.symbol.file === wanted),
  );
  if (o.focus && matches.length === 0 && scan.level && scan.level !== 'replay')
    matches.push(sourceFocus(base, o.focus));
  if (o.focus && matches.length !== 1) throw new Error('Select one measured path::function from scan');
  const hot =
    matches[0] ?? ranked.find((h) => h.self > 0 || h.calls) ?? ranked[0] ?? scan.hot.find((h) => h.known);
  if (memory && hot && scan.hot.some((h) => h !== hot && symbolId(h.symbol) === symbolId(hot.symbol)))
    throw new Error('No unique memory target. Choose a measured function with --focus path::function.');
  if (!hot || !hot.known)
    throw new Error(
      scan.level === 'workload'
        ? 'Select --focus path/to/source for a workload trial.'
        : 'No replayable project function measured. Use a longer workload with a named function.',
    );
  const focus = hot.symbol;
  if (o.calls && replay && symbolId(focus) !== symbolId(replay))
    throw new Error(
      'This session requires call replay for ' +
        symbolId(replay) +
        '. Start a new scan with the intended --focus.',
    );
  if (
    o.scenario &&
    focus.file.toLowerCase() ===
      o.scenario
        .replaceAll('\\', '/')
        .replace(/^(\.\/)+/, '')
        .toLowerCase()
  )
    throw new Error('Choose an application source file, not the scenario definition.');
  let additional: ExtraTarget[] | undefined;
  if (group) {
    if (!ranked.includes(hot) || !(hot.self || hot.calls))
      throw new Error('Select a measured application function for a multi-function trial.');
    const selected = new Set([symbolId(focus)]);
    additional = [];
    const extra =
      o.also ??
      ranked
        .filter((h) => h.rewrites?.length && h !== hot && !!(h.self || h.calls))
        .slice(0, 2)
        .map((h) => symbolId(h.symbol));
    if (o.bundle && (!hot.rewrites?.length || !extra.length))
      throw new Error(
        'Found fewer than two built-in changes. Try --native or use prepare with --focus and --also.',
      );
    for (const id of extra) {
      const found = ranked.filter(
        (h) => (h.symbol.name === id || symbolId(h.symbol) === id) && !!(h.self || h.calls),
      );
      if (found.length !== 1)
        throw new Error('Choose a unique, measured application function for --also (' + id + ').');
      const row = found[0]!,
        key = symbolId(row.symbol);
      if (selected.has(key)) throw new Error('Each function may be selected only once (' + key + ').');
      selected.add(key);
      // The pinned strategy names only the primary edit. Keep the other
      // edits identical when the user runs the command from a memory plan.
      const rewrite = (o.goal === 'memory' && row.rewrites?.find(savesStorage)) || row.rewrites?.[0];
      additional.push({ focus: row.symbol, runtime: row.runtime, rewrite });
    }
  }
  if (protectedSource(hot.symbol.file))
    throw new Error('Choose an application source file outside test and configuration paths');
  const issue = issueFor(scan, hot);
  const insight = opportunity(scan, hot);
  const share = insight.share;
  const source = language(focus.file);
  const warnings = outputWarnings(scan);
  if (scan.quick)
    warnings.push(
      'Quick scan. Run a full scan for argument counts and a complete source map before choosing a port.',
    );
  if (local && lead && symbolId(lead) !== symbolId(focus))
    warnings.push(
      'Selected a measured function with a built-in change. Use --focus ' +
        symbolId(lead) +
        ' to inspect the leading cost.',
    );
  if (
    scan.level &&
    scan.level !== 'replay' &&
    (!scan.callReplay || symbolId(scan.callReplay.target) !== symbolId(focus))
  )
    warnings.push(
      'Whole-workload evidence only. Check outputs, state and project tests. No per-call replay.',
    );
  if (scan.level === 'workload' && !scan.callReplay)
    warnings.push('No function timing. The selected file is an editing scope, not a measured hotspot.');
  const choices: Choice[] = [];
  const cpu = !issue || ['hot-compute', 'repeated-call'].includes(issue.kind);
  const transferable = cpu && hot.pure && (issue?.portable ?? true);
  if (mode !== 'port') {
    const rewrites =
      !cpu &&
      !o.strategy &&
      !group &&
      ['n-plus-one', 'repeated-io', 'sequential-waits'].includes(issue?.kind ?? '')
        ? []
        : (hot.rewrites ?? []);
    for (const rewrite of rewrites) {
      let strategy = rewrite.strategy;
      if (choices.some((c) => c.strategy === strategy)) {
        const key = rewrite.strategy + '-' + rewrite.line;
        strategy = key;
        for (let i = 2; choices.some((c) => c.strategy === strategy); i++) strategy = key + '-' + i;
      }
      choices.push({
        kind: 'local',
        language: source,
        strategy,
        available: true,
        rewrite,
        reason: rewrite.reason,
      });
    }
    const strategies = new Set(issue?.strategies.length ? issue.strategies : ['algorithm']);
    if (
      cpu &&
      cacheable(scan, hot) &&
      hot.calls &&
      hot.distinct &&
      hot.calls > 4 * hot.distinct &&
      hot.calls >= 16
    )
      strategies.add('cache');
    if (issue?.kind !== 'repeated-io' && !cacheable(scan, hot)) strategies.delete('cache');
    if (cpu || !strategies.size) strategies.add('algorithm');
    for (const strategy of strategies)
      if (!choices.some((c) => c.strategy === strategy))
        choices.push({
          kind: 'local',
          strategy,
          language: source,
          reason:
            !rewrites.length &&
            (strategy === 'algorithm' ||
              (issue?.strategies[0] === strategy && insight.kind !== 'hot-compute'))
              ? insight.suggestion
              : (advice[strategy] ?? 'Optimize this operation in the project language.'),
          available: true,
        });
  }
  if (!scan.ports && mode === 'port') throw new Error('This project disables ports in fast.toml');
  if (mode !== 'native' && scan.ports) {
    if (!transferable)
      warnings.push('This region may depend on I/O or mutable state. Prefer the original language.');
    if (hot.self > 0 && hot.calls && hot.self / hot.calls < 0.00005)
      warnings.push('Tiny calls. Batch the boundary or conversion cost may dominate.');
    if (mode === 'port' || (transferable && share >= 0.05)) {
      const code = readFileSync(join(base, focus.file), 'utf8')
        .split(/\r?\n/)
        .slice(Math.max(0, focus.line - 1), focus.line + 54)
        .join('\n');
      const numeric = /\b(range|float|matrix|array|Uint\w+|Math|sum|sqrt)\b/.test(code);
      const definitions = targets(base);
      const projectFiles: Record<string, string[]> = {
        rust: ['Cargo.toml', 'native/Cargo.toml'],
        cpp: ['CMakeLists.txt', 'binding.gyp', 'native/CMakeLists.txt'],
        zig: ['build.zig', 'native/build.zig'],
        go: ['go.mod', 'native/go.mod'],
      };
      const textHeavy = /\b(parse|decode|tokenize|split|encode|replace|regex|str|bytes)\b/i.test(code);
      const tiny = hot.self > 0 && !!hot.calls && hot.self / hot.calls < 0.00005;
      const forced = o.target === 'c++' ? 'cpp' : o.target;
      if (forced === source)
        throw new Error('Already in ' + source + '. Use --native for a same-language change.');
      if (forced && !definitions.some((t) => t.language === forced))
        throw new Error(
          'Unknown target. Choose ' +
            definitions.map((t) => t.language).join(', ') +
            ' or add fast-targets.json',
        );
      const availableTool = executableLookup(installed, o.mode === 'port' || !!forced);
      const ports = definitions
        .filter(
          (t) => t.language !== source && (!t.manual || !!forced) && (!forced || t.language === forced),
        )
        .map((t) => {
          const tool =
            t.tool === 'clang++' && !availableTool(t.tool) && availableTool('g++') ? 'g++' : t.tool;
          const available = availableTool(tool);
          const existing = projectFiles[t.language]?.find((name) => existsSync(join(base, name)));
          const evidence = [];
          let score = available ? 100 : 0;
          if (existing) {
            score += 45;
            evidence.push('Reuses ' + existing + '.');
          }
          if (numeric && t.language === 'cpp') {
            score += 24;
            evidence.push('Numeric loop detected.');
          }
          if (textHeavy && t.language === 'rust') {
            score += 24;
            evidence.push('Text processing detected.');
          }
          if (tiny && t.language === 'zig') {
            score += 12;
            evidence.push('Prefer a small ABI and batch tiny calls.');
          }
          if (t.language === 'go' && !existing) {
            score -= 12;
            evidence.push('Go adds a runtime to this project.');
          }
          if (!available) evidence.push('Missing ' + tool + '.');
          return {
            score,
            choice: {
              kind: 'port' as const,
              strategy: 'port-' + t.language,
              language: t.language,
              tool,
              available,
              reason: [...evidence, t.reason].join(' '),
            },
          };
        })
        .sort((a, b) => b.score - a.score);
      if (!forced && ports[0]?.score === ports[1]?.score)
        warnings.push('No clear target from the source. Benchmark the top candidates before choosing.');
      choices.push(...ports.map((p) => p.choice));
    }
  }
  if (!choices.length) throw new Error('No strategies enabled');
  // Keep the original strategy names when changing the display order, so
  // a reviewed plan can still be selected with --strategy or through MCP.
  if (o.strategy)
    choices.sort((a, b) => Number(b.strategy === o.strategy) - Number(a.strategy === o.strategy));
  else if (memory)
    choices.sort((a, b) => Number(savesStorage(b.rewrite)) - Number(savesStorage(a.rewrite)));
  const reducing = memory && savesStorage(choices[0]?.rewrite);
  return {
    mode,
    focus,
    additional,
    share,
    choices,
    warnings,
    reason:
      (reducing
        ? 'This edit can avoid temporary storage. Check peak memory across the full command.'
        : undefined) ??
      (scan.callReplay && symbolId(focus) === symbolId(scan.callReplay.target)
        ? scan.callReplay.distinct + ' distinct inputs for call replay'
        : undefined) ??
      (scan.level === 'workload' ? 'Whole-workload baseline · choose a source scope' : undefined) ??
      insight.evidence,
  };
}
export function brief(s: Session, a: Attempt) {
  const t = a.focus,
    c = a.choice;
  const evidence =
    s.scan.level === 'workload'
      ? ['File-level scope. Profile or inspect the cause before editing.']
      : briefContext(s.scan, t);

  return [
    '# Fast Anything   /   ' + a.id,
    'Optimize ' + symbolId(t) + ' near line ' + t.line + '.',
    ...(a.objective?.slowdown !== undefined
      ? [
          'Reduce ' +
            (
              {
                memory: 'peak memory',
                cpu: 'CPU time',
                gpu: 'sampled GPU engine time',
                vram: 'sampled video memory',
              } as Record<string, string>
            )[a.objective.goal] +
            ' while preserving behavior. The maximum elapsed time increase is ' +
            (a.objective.slowdown * 100).toFixed(2) +
            '%.',
        ]
      : []),
    ...(a.additional ?? []).map(
      (h) =>
        'Also optimize ' +
        symbolId(h.focus) +
        ' near line ' +
        h.focus.line +
        '. ' +
        (h.rewrite?.reason ?? 'Preserve all call behavior.'),
    ),
    ...Object.entries(a.objective ?? {})
      .filter(([k]) => k.startsWith('max'))
      .map(
        ([key, v]) =>
          'Every measured trial run must meet --' +
          key.replace(/[A-Z]/, (x) => '-' + x.toLowerCase()) +
          ' ' +
          v +
          '. Missing readings block acceptance.',
      ),
    'Workload  ' + s.scan.command,
    ...(a.runtime
      ? [
          'The workload runs ' +
            symbolId(a.runtime) +
            '. Edit the TypeScript source. Verification rebuilds the executable and replays its output.',
        ]
      : []),
    ...evidence,
    ...architectureBrief(s.scan, t),
    ...(s.search?.autonomous
      ? s.attempts
          .filter((x) => s.comparison?.includes(x.id) && x.result)
          .slice(-6)
          .map((x) => {
            const r = x.result!;
            const reason =
              r.suite && r.suite.status !== 'pass'
                ? 'project checks'
                : r.timing?.limits && r.timing.limits.status !== 'pass'
                  ? 'resource limits'
                  : r.status === 'keep'
                    ? 'completed one measured objective'
                    : r.timing
                      ? 'timing or resource comparison'
                      : 'validation';
            return (
              'Prior trial ' +
              x.id +
              ' · ' +
              x.choice.strategy +
              ' on ' +
              JSON.stringify(symbolId(x.focus)) +
              ' · ' +
              r.status +
              ' (' +
              reason +
              '). Try a different change.'
            );
          })
      : []),
    ...(s.search?.objectives
      ? [
          'Compare ' +
            s.search.objectives.join(', ') +
            ' together. The first is the required goal. Missing readings block selection.',
        ]
      : []),
    ...(s.reviewPlan
      ? [
          'All ' +
            s.reviewPlan.steps.length +
            ' checks in the reviewed project plan must pass on the patch. Leave the plan and fixtures alone.',
        ]
      : []),
    ...(a.additional ?? []).flatMap((extra) => [
      'Also · ' + symbolId(extra.focus),
      ...briefContext(s.scan, extra.focus),
    ]),
    'Try ' + c.strategy + ' in ' + c.language + '.' + (evidence.includes(c.reason) ? '' : ' ' + c.reason),
    'Edit only ' +
      [...new Set([t.file, ...(a.additional ?? []).map((h) => h.focus.file)])].join(', ') +
      ' in this checkout. Keep the public signature, edge cases, mutations, output, errors and writes. Keep other functions unchanged.',
    c.kind === 'port'
      ? 'New sources belong in native/. Use ' +
        c.tool +
        ' and a reproducible build. Supply an original-language fallback. Put build steps in native/build.py or native/build.mjs, or provide a build argv during verification.'
      : 'Use the project language and existing dependencies. Do not introduce a native bridge.',
    'Leave changes in this checkout. Never edit tests, workloads, configuration or instrumentation. Do not run Fast Anything recursively.',
    s.scan.callReplay && symbolId(s.scan.callReplay.target) === symbolId(t)
      ? s.scan.callReplay.adapter === 'command'
        ? 'The verifier compares command output for individual inputs plus the complete workload. Preserve stdout, declared outputs and state.'
        : 'The verifier replays the selected function on private copies. Preserve its signature, return values and argument mutations. Whole-workload checks cover output, declared state and timing.'
      : s.scan.level && s.scan.level !== 'replay'
        ? 'Only whole-workload results, declared state and output, project checks, memory and timing can be compared here. Preserve all behavior and test edge cases independently.'
        : 'Verification uses independent replay, generated cases, project checks, observed writes, peak memory and interleaved whole-workload runs.',
  ].join('\n');
}
