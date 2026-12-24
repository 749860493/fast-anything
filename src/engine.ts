import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  symbolId,
  type Command,
  type Attempt,
  type Scan,
  type Session,
  type Result,
  type Choice,
  type Search,
  type ReviewPlan,
  searchFields,
  type View,
  type Options,
  type Progress,
  artifactFields,
  checkFields,
  options,
  version,
} from './model.js';
import { atomic, bin, errorText, hash, launchEditor, tools, worker } from './system.js';
import { coverage, integrate, language, languageInfo, protectedSource } from './languages.js';
import { snapshot, copy } from './checkout.js';
import { Vault, commit, diagnoseExcludedProgram, git, safe } from './workspace.js';
import { plan, brief, targets } from './planner.js';
import { recipe } from './recipes.js';
import { question, advise } from './advisor.js';
import { nonce } from './system.js';
import { focusContext, opportunity, priorities } from './insights.js';
import { guide } from './guidance.js';
import { report } from './report.js';
import { consistentReview } from './checks/binding.js';
import { explainTradeoffs } from './decision.js';
import { architecture } from './architecture.js';
import { rankWithMemory } from './performance-memory.js';
import {
  choose,
  experiments,
  editorExperiment,
  flexible,
  splitTrial,
  recombine,
  searchSettings,
  objective,
  rankedTradeoffs,
  resumeOptions,
  type Experiment,
} from './optimizer.js';
import { caps, sameCaps, enforceLimits, needsGraphics } from './limits.js';

export function best(s: Session) {
  return choose(s);
}
type Deadline = { start: number; timer: AbortController; search: Search; user?: AbortSignal };
// A synchronous planner or Git operation can occupy the event loop long
// enough to delay the timer. Check the monotonic clock at phase boundaries.
function checkpoint(clock?: Deadline) {
  if (!clock) return;
  if (performance.now() - clock.start >= clock.search.budget * 1000) clock.timer.abort();
  clock.timer.signal.throwIfAborted();
}
function elapsed(clock: Deadline) {
  return Math.round(performance.now() - clock.start) / 1000;
}
function request(s: Session, state: string) {
  return {
    state,
    base: join(state, 'base'),
    argv: s.execution?.argv ?? s.request.argv,
    jsBuild: s.execution?.build,
    jsCheck: s.execution?.typecheck,
    jsImports: s.execution?.imports,
    jsConfig: s.execution?.config,
    jsLinks: s.modules,
    whole: s.request.whole || !!s.scan.callReplay,
    profileCommand: s.request.profileCommand,
    test: s.execution?.test ?? s.request.test,
    workload: s.request.workload,
    goal: s.objective?.goal ?? s.search?.goal,
    slowdown: (s.objective ?? s.search)?.slowdown,
  };
}
// Older interrupted sessions can contain the scan request before any
// attempt or search metadata was saved. Preserve the requested limits.
function inherited(s: Session) {
  return s.objective ?? objective(s.search ?? s.request ?? {});
}
function requestedGoal(current: NonNullable<Session['objective']>, o: Options) {
  if (!o.goal || (o.goal === current.goal && o.slowdown === undefined)) return { ...current, ...caps(o) };
  return { ...caps(current), ...objective(o) };
}
function currentAttempt(s: Session) {
  return s.currentAttempt ? s.attempts.find((a) => a.id === s.currentAttempt) : s.attempts.at(-1);
}
function select(s: Session, id?: string) {
  const a = id ? s.attempts.find((a) => a.id === id) : currentAttempt(s);
  if (!a) throw new Error('No matching attempt. Run prepare first.');
  return a;
}
function visibleScan(data: Scan) {
  const { flame: _, links: _links, ...other } = data;
  const hot = data.hot.slice(0, 12);
  const primary = data.level === 'workload' ? [] : priorities(data).slice(0, 5);
  for (const h of primary) if (!hot.includes(h)) hot.push(h);
  const opportunities = primary.map((h) => opportunity(data, h));
  for (const row of data.hot.slice(12))
    if (hot.length < 18 && row.rewrites?.length && !hot.includes(row)) hot.push(row);
  return { ...other, flame: [], hot, opportunities, issues: data.issues.slice(0, 10) };
}
export class Engine {
  readonly vault: Vault;
  readonly progress: Progress;
  readonly signal?: AbortSignal;
  constructor(root: string, progress: Progress = () => {}, signal?: AbortSignal) {
    this.signal = signal;
    this.vault = new Vault(root);
    this.progress = progress;
  }
  async execute(command: Command, input: Options = {}): Promise<View> {
    this.signal?.throwIfAborted();
    if (command !== 'optimize' && Object.keys(input).some((k) => Object.hasOwn(searchFields, k)))
      throw new Error('Use --objectives, --no-memory and --autonomous with optimize.');
    if (command === 'check') {
      const { runChecks } = await import('./checks/index.js');
      return guide(
        await runChecks(this.vault, input, this.signal, (kind, args, label) => {
          const step = new Engine(
            this.vault.root,
            (text) => this.progress(label + ' · ' + text),
            this.signal,
          );
          // A plan holds the writer lock across all runtime checks. Size audits
          // are read-only and use the same path as an individual CLI invocation.
          return kind === 'size' ? step.execute(kind, args) : step.perform(kind, args, undefined, true);
        }),
      );
    }
    if (
      Object.keys(input).some(
        (key) =>
          Object.hasOwn(checkFields, key) &&
          (command !== 'optimize' || !['checks', 'planHash'].includes(key)),
      )
    )
      throw new Error('Use --checks, --only, --dry-run or --plan-hash with check.');
    const artifactGoal = input.goal === 'size' || input.goal === 'cost';
    const isArtifact = command === 'size' || (command === 'optimize' && artifactGoal);
    if (isArtifact) {
      const clean = options.parse(input);
      if (command === 'size' && clean.goal)
        throw new Error('Use size to measure, or optimize --goal size|cost to create copies.');
      for (const [key, value] of Object.entries(clean)) {
        if (value !== undefined && key !== 'goal' && !Object.hasOwn(artifactFields, key))
          throw new Error('Artifact checks do not run project commands. Remove the ' + key + ' option.');
      }
      const { analyzeSize } = await import('./size/index.js');
      const run = async () => ({
        action: command,
        size: await analyzeSize(this.vault, clean, this.progress, this.signal),
      });
      return guide(await (command === 'size' ? run() : this.measure(run)));
    }
    if (
      artifactGoal ||
      Object.entries(input).some(([k, v]) => v !== undefined && Object.hasOwn(artifactFields, k))
    )
      throw new Error('Use size --artifact PATH or optimize --goal size|cost --artifact PATH.');
    if (command === 'optimize') {
      const clean = options.parse(input);
      if (clean.objectives) {
        if (clean.goal && clean.goal !== clean.objectives[0])
          throw new Error('The first entry of --objectives must match --goal.');
        clean.goal = clean.objectives[0]!;
      }
      if (clean.autonomous) clean.deep = true;
      const search = searchSettings(clean);
      if (clean.checks !== undefined || clean.planHash !== undefined) {
        const { pinReview } = await import('./checks/plan.js');
        search.reviewPlan = pinReview(this.vault.root, clean);
      }
      const timer = new AbortController();
      const handle = setTimeout(() => timer.abort(), search.budget * 1000);
      handle.unref();
      const clock = { start: performance.now(), timer, search, user: this.signal };
      const timed = new Engine(
        this.vault.root,
        this.progress,
        this.signal ? AbortSignal.any([this.signal, timer.signal]) : timer.signal,
      );
      try {
        return guide(await timed.perform(command, clean, clock));
      } catch (error) {
        this.signal?.throwIfAborted();
        if (!timer.signal.aborted || search.stop !== 'running') throw error;
        search.elapsed = elapsed(clock);
        search.stop = 'budget';
        return guide({ action: command, search });
      } finally {
        clearTimeout(handle);
      }
    }
    return guide(await this.perform(command, input));
  }
  private async measure(run: () => Promise<View>, locked = false): Promise<View> {
    const save = async () => {
      const result = await run();
      try {
        const { record } = await import('./studio.js');
        record(this.vault, result);
      } catch {
        this.progress('Could not save this measurement to Studio.');
      }
      return result;
    };
    return locked ? save() : this.vault.locked(save);
  }
  private async perform(command: Command, input: Options, clock?: Deadline, locked = false): Promise<View> {
    const measure = (run: () => Promise<View>) => this.measure(run, locked);
    const o = options.parse(input),
      v = this.vault;
    if (!clock && (o.deep || o.budget)) throw new Error('Use --deep and --budget with optimize.');
    const regression = command === 'guard' || command === 'investigate';
    const limits = caps(o);
    if (
      Object.keys(limits).length &&
      !['resources', 'optimize', 'go', 'prepare', 'verify', 'plan'].includes(command)
    )
      throw new Error('Use resource limits with resources, optimize, go, prepare, verify or plan.');
    if (o.goal && !regression && !['optimize', 'go', 'prepare', 'verify', 'plan'].includes(command))
      throw new Error('Use --goal with optimize, go, prepare, verify, guard, investigate or plan.');
    if (o.resident !== undefined && command !== 'leaks')
      throw new Error('Use --resident with leaks and a local HTTP scenario.');
    if (o.language && command !== 'languages') throw new Error('Use --language only with languages.');
    if (command === 'leaks') {
      const { runLeaks } = await import('./leaks/index.js');
      return measure(async () => ({
        action: command,
        leaks: await runLeaks(v, o, this.progress, this.signal),
      }));
    }
    if (o.inputs) {
      if (
        !o.focus ||
        !o.argv?.length ||
        o.quick ||
        o.profileCommand ||
        o.script ||
        o.workload ||
        o.workspace
      )
        throw new Error(
          'Use --inputs FILE with --focus SOURCE and a command after --, without another workload or profiler.',
        );
      o.inputs = o.inputs.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
      o.focus = o.focus.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
      o.calls = true;
    }
    if (o.calls && (!['scan', 'go', 'optimize'].includes(command) || o.whole || o.scenario || o.session))
      throw new Error('Use --calls with a new scan, go or optimize, without --scenario or --whole.');
    if (!regression && o.slowdown !== undefined && objective(o).slowdown === undefined)
      throw new Error('Use --max-slowdown with guard, investigate or --goal memory, cpu, gpu or vram.');
    if (!regression && (o.base || o.head || o.steps || o.timeout || o.growth !== undefined))
      throw new Error('Git comparison options require guard or investigate.');
    if (o.steps && command !== 'investigate') throw new Error('Use --steps with investigate.');
    if (command === 'studio') {
      if (Object.keys(o).length) throw new Error('Use studio --cwd PATH without a workload.');
      const { studio } = await import('./studio.js');
      const dashboard = studio(v);
      return { action: command, studio: dashboard, message: 'Dashboard saved to ' + dashboard.path };
    }
    if (command === 'service') {
      if (Object.keys(o).some((k) => k !== 'scenario'))
        throw new Error('Use service with --scenario PATH or fast-service.json.');
      const { runService } = await import('./service/index.js');
      return measure(async () => ({
        action: command,
        service: await runService(v.root, {
          scenario: o.scenario,
          signal: this.signal,
          progress: this.progress,
        }),
      }));
    }
    if (o.scenario) {
      if (!regression && !['scan', 'go', 'optimize', 'resources'].includes(command))
        throw new Error(
          'Use --scenario with service, leaks, resources, scan, go, optimize, guard or investigate.',
        );
      if (o.argv || o.script || o.workload || o.workspace || o.profileCommand || o.session || o.quick)
        throw new Error('Use --scenario without another workload, profiler or session.');
      const { serviceDriver } = await import('./service/index.js');
      o.argv = serviceDriver(o.scenario);
      if (!regression) o.whole = true;
    }
    if (command === 'resources') {
      const { measureResources } = await import('./resources.js');
      return measure(async () => ({
        action: command,
        resources: await measureResources(v, o, this.progress, this.signal),
      }));
    }
    if (regression) {
      const allowed = new Set([
        'base',
        'head',
        'steps',
        'timeout',
        'slowdown',
        'goal',
        'growth',
        'runs',
        'scenario',
        'argv',
        'workload',
        'script',
        'workspace',
        'noInfer',
        'test',
        'build',
      ]);
      for (const key of Object.keys(o))
        if (!allowed.has(key)) throw new Error('Unsupported option for ' + command + ': ' + key);
      const { runRegression } = await import('./regression/index.js');
      return measure(async () => ({
        action: command,
        regression: await runRegression(v.root, command, o, this.progress, this.signal),
      }));
    }
    if (o.quick && ((command !== 'scan' && !clock) || o.session || o.whole || o.profileCommand))
      throw new Error('--quick requires a Python, JavaScript or TypeScript scan');
    if (command === 'inspect') {
      const { inspectProject } = await import('./ts/project.js');
      const project = inspectProject(v.root);
      const checkPlan = existsSync(join(v.root, 'fast-checks.json')) ? 'fast-checks.json' : undefined;
      return { action: command, root: v.root, project, checkPlan };
    }
    if (command === 'doctor' || command === 'languages') {
      const languageSupport = languageInfo(o.language);
      if (command === 'languages') {
        const one = o.language ? languageSupport[0] : undefined;
        const message = one
          ? [
              one.language + ' · ' + one.extensions.map((ext) => '.' + ext).join(' '),
              'Profile · ' + one.profile + '   Replay · ' + one.replay,
              'Tools on PATH · ' + (one.onPath.join(', ') || 'none of ' + one.tools.join(', ')),
              one.note,
              ...(one.example ? ['From the package root · ' + one.example] : []),
              'For executable workloads, use --inputs for stdin cases or --whole for the complete run.',
            ].join('\n')
          : [
              coverage.sources.length + ' recognized source families',
              'Integrated replay · ' + coverage.replay.join(', '),
              'Additional automatic probes for eligible functions · ' + coverage.callProbes.length,
              'Source families with example drivers or stdin cases · ' +
                languageSupport.filter((row) => row.replay === 'driver' && row.example).length,
              'Whole-workload and stdin checks · any executable with deterministic output',
              'Use languages --language NAME or --details for the full matrix.',
            ].join('\n');
        return { action: command, root: v.root, languageSupport, support: coverage, message };
      }
      const info = tools(true);
      info.worker = existsSync(bin)
        ? (await worker<{ version: string }>({ op: 'version' }, this.progress, this.signal)).version
        : null;
      info.profiler = existsSync(
        join(bin, '..', 'fa-profiler' + (process.platform === 'win32' ? '.exe' : '')),
      )
        ? 'installed'
        : null;
      return {
        action: command,
        root: v.root,
        tools: info,
        languageSupport,
        support: coverage,
        message:
          'Replay    Python · JavaScript · TypeScript\nCalls     ' +
          coverage.callProbes.join(' · ') +
          ' (eligible functions)\nDriver    --calls with fast-replay.json for other languages\nInputs    --inputs cases.json --focus FILE -- COMMAND for stdin and stdout\nProfile   Ruby · PHP · Go · Java · Kotlin · C · C++ · C# · CUDA · Swift · R · PowerShell\nWorkload  Any executable with observable output\nPort      ' +
          targets(v.root)
            .filter((t) => !t.manual)
            .map((t) => t.language)
            .join(' · ') +
          '\nScope     ' +
          coverage.sources.length +
          ' recognized source families and custom text files\nEngine    ' +
          version,
      };
    }
    if (command === 'history')
      return {
        action: command,
        history: v
          .list()
          .slice(0, 30)
          .map((key) => {
            const s = v.load(key);
            return {
              id: s.id,
              command: s.scan.command,
              created: s.created,
              verdict: s.delivery
                ? 'interrupted'
                : s.applied
                  ? 'applied'
                  : s.undone
                    ? 'undone'
                    : best(s)
                      ? 'verified'
                      : currentAttempt(s)?.result?.status === 'keep'
                        ? 'inconclusive'
                        : (currentAttempt(s)?.result?.status ?? 'open'),
            };
          }),
      };
    if (command === 'init') {
      const path = join(v.root, 'fast.toml');
      if (existsSync(path))
        throw new Error('fast.toml already exists. Review it with fast-anything inspect.');
      const { execution, configText } = await import('./ts/project.js');
      writeFileSync(path, configText(execution(v.root, o, true)), { flag: 'wx' });
      return { action: command, message: 'Created ' + path };
    }
    // Session metadata is replaced atomically. A person can inspect the last
    // saved measurement while an agent is verifying a separate trial.
    const readOnly = command === 'status' || command === 'context' || (command === 'plan' && !o.agent);
    const perform = async (): Promise<View> => {
      if (o.whole && o.profileCommand) throw new Error('Choose --whole or --profile-command');
      if (o.target && o.mode === 'native') throw new Error('--target cannot be combined with --native');
      if (o.workload && o.argv?.length) throw new Error('Pass a named workload or an argv');
      const isNew = command === 'scan' || ((command === 'go' || command === 'optimize') && !o.session);
      if (isNew && o.session) throw new Error('Scanning starts a new session');
      if (
        !isNew &&
        (o.argv?.length ||
          o.workload ||
          o.test ||
          o.whole ||
          o.profileCommand ||
          o.workspace ||
          o.script ||
          o.noInfer)
      )
        throw new Error('Change workload or checks by starting a new scan');
      const busy = readOnly && v.hasWriter();
      if (busy && command === 'status' && !o.session && !v.list().length)
        return { action: command, busy: true };
      const pin = clock?.search.reviewPlan;
      const s = isNew ? await this.scan(o, pin) : v.load(o.session);
      if (s.delivery && !['undo', 'status', 'report', 'context', 'diff'].includes(command))
        throw new Error(
          'An interrupted file update needs recovery. Review status and run undo for this session.',
        );
      const previousReview = s.reviewPlan;
      if (!s.objective && !s.search && (s.request.goal || Object.keys(caps(s.request)).length))
        s.objective = inherited(s);
      const state = v.dir(s.id),
        base = join(state, 'base');
      const planning = ['prepare', 'go', 'optimize', 'verify'].includes(command);
      if (planning && !consistentReview(s))
        throw new Error('The saved check plan is inconsistent. Start a new scan.');
      if (planning && (s.reviewPlan || pin)) {
        const { assertReview } = await import('./checks/plan.js');
        if (
          pin &&
          s.reviewPlan &&
          (pin.planHash !== s.reviewPlan.planHash || pin.checks !== s.reviewPlan.checks)
        )
          throw new Error('Change the reviewed check plan by starting a new scan.');
        const expected = s.reviewPlan ?? pin!;
        assertReview(v.root, expected);
        assertReview(base, expected);
        s.reviewPlan = expected;
        if (clock) clock.search.reviewPlan = expected;
      }
      const reply = (details: Partial<View> = {}): View => {
        const tradeoffs = rankedTradeoffs(s);
        const decision = tradeoffs && explainTradeoffs(tradeoffs, s.attempts, s.search);
        return {
          action: command,
          session: s.id,
          ...(busy ? { busy: true } : {}),
          delivery: s.delivery,
          applied: s.applied,
          undone: s.undone,
          winner: s.delivery ? undefined : tradeoffs ? tradeoffs.preferred : best(s)?.id,
          ...(s.currentAttempt ? { currentAttempt: s.currentAttempt } : {}),
          ...(['scan', 'status', 'go', 'plan', 'context', 'optimize', 'report'].includes(command)
            ? { architecture: architecture(s.scan) }
            : {}),
          ...(s.reviewPlan ? { reviewPlan: s.reviewPlan } : {}),
          ...(tradeoffs ? { tradeoffs, decision } : {}),
          ...(s.objective ? { objective: s.objective } : {}),
          ...(['scan', 'status', 'go', 'optimize'].includes(command) ? { execution: s.execution } : {}),
          ...(['status', 'optimize', 'report'].includes(command) && s.search ? { search: s.search } : {}),
          ...details,
        };
      };
      if (command === 'scan') return reply({ scan: visibleScan(s.scan) });
      if (command === 'context') {
        if (o.attempt && o.focus) throw new Error('Choose --focus or --attempt for context.');
        const attempt = o.attempt ? select(s, o.attempt) : undefined;
        const context = focusContext(s.scan, attempt ? symbolId(attempt.focus) : o.focus);
        const flags = attempt?.result?.replay?.buildFlags;
        if (flags?.length)
          context.constraints.push('The replay restored these build flags · ' + flags.join(', ') + '.');
        return reply({ context });
      }
      if (command === 'status') {
        const current = currentAttempt(s);
        return reply({
          scan: visibleScan(s.scan),
          attempts: s.attempts,
          ...(!busy && !best(s) && current && !current.result
            ? { workspace: join(state, current.id, 'edit') }
            : {}),
          message: s.delivery
            ? 'Interrupted ' + s.delivery.operation + '. Use undo to restore the original files.'
            : s.applied
              ? 'Applied ' + s.applied
              : s.undone
                ? 'Undone ' + s.undone
                : undefined,
        });
      }
      if (command === 'report')
        return reply({ attempts: s.attempts, report: report(s, state, best(s)?.id) });
      if (command === 'diff') {
        const a = select(s, o.attempt ?? best(s)?.id);
        const patch = a.patch
          ? readFileSync(join(state, a.id, 'change.patch'), 'utf8')
          : v.patch(s, a, targets(base).find((t) => t.language === a.choice.language)?.extension).patch;
        if (a.patch && hash(patch) !== a.patch) throw new Error('Saved patch changed. Verify again.');
        let draftChanged = false;
        if (a.patch && existsSync(join(state, a.id, 'edit'))) {
          try {
            const current = v.patch(
              s,
              a,
              targets(base).find((t) => t.language === a.choice.language)?.extension,
            );
            draftChanged = hash(current.patch) !== a.patch;
          } catch {
            draftChanged = true;
          }
        }
        return reply({ attempt: a, diff: patch, ...(draftChanged ? { draftChanged: true } : {}) });
      }
      if (command === 'apply' || command === 'undo') {
        const undo = command === 'undo';
        if (undo && !s.applied && !s.delivery) throw new Error('Nothing applied in this session');
        if (!undo && s.applied) throw new Error('Already applied. Undo first.');
        const id = undo ? (s.delivery?.attempt ?? s.applied) : best(s)?.id;
        if (!id || (o.attempt && o.attempt !== id))
          throw new Error('Only the winning attempt can be applied or undone');
        const a = select(s, id);
        if (!undo && s.reviewPlan) (await import('./checks/plan.js')).assertReview(v.root, s.reviewPlan);
        v.deliver(s, a, undo);
        if (existsSync(join(state, 'PROOF.md')) || existsSync(join(state, 'report.html')))
          report(s, state, best(s)?.id);
        return reply({
          attempt: a,
          message:
            (undo ? 'Reverted ' : 'Applied ') +
            a.id +
            (a.build && !undo ? '\nRebuild after checkout with ' + a.build.join(' ') : ''),
        });
      }
      if (s.applied) throw new Error('Undo the applied attempt or start another scan');
      // Reusing a session must not let a previous winner qualify for a new
      // objective or for an incompatible slowdown limit.
      const selectGoal = (next: NonNullable<Session['objective']>) => {
        const current = inherited(s);
        if (s.objectives && next.goal !== s.objectives[0])
          throw new Error('Use optimize --session with the new primary goal to start a new comparison.');
        if (current.goal !== next.goal || current.slowdown !== next.slowdown || !sameCaps(current, next)) {
          s.comparison = [];
          s.search = undefined;
        }
        s.objective = next;
      };
      if (command === 'verify') {
        const a = select(s, o.attempt);
        s.currentAttempt = a.id;
        if (a.implementation === 'builtin' && !a.patch) a.implementation = 'custom';
        if (s.reviewPlan) a.reviewPlan = s.reviewPlan;
        const prior = a.result?.timing;
        const current = inherited(s);
        const previous =
          a.objective ??
          (prior?.goal ? objective({ goal: prior.goal, slowdown: prior.maxSlowdown }) : current);
        // Retain the historical single goal on a deliberate recheck, while
        // honoring current ceilings, slowdown allowances and multi-goal criteria.
        const active = s.objectives || current.goal === previous.goal ? current : previous;
        selectGoal(requestedGoal({ ...caps(previous), ...active, ...caps(current) }, o));
        a.objective = s.objective;
        if (s.comparison && !s.comparison.includes(a.id)) s.comparison = [a.id];
        await this.verify(s, a, o);
        return reply({
          attempt: a,
        });
      }
      const current = inherited(s);
      const desired = requestedGoal(current, o);
      const opts = { ...resumeOptions(s.request, o), ...desired, slowdown: desired.slowdown };
      let p = plan(s.scan, base, opts);
      const shouldAsk =
        command === 'plan' || (command === 'go' && (o.agent === 'codex' || o.agent === 'claude'));
      if (o.agent && shouldAsk && !o.strategy && p.choices.filter((c) => c.available).length > 1) {
        this.progress('Reviewing the measured hotspot with ' + o.agent);
        const audit = join(state, 'advice-' + nonce());
        await copy(v, s, audit, this.progress, this.signal);
        const reply = await launchEditor(o.agent, audit, question(p, s.scan), state, true, this.signal);
        try {
          p = advise(p, reply);
        } catch (e) {
          p.warnings.push(
            'No valid agent recommendation. Using the local ranking. ' + errorText(e).slice(0, 100),
          );
        }
      }
      if (command === 'plan')
        return reply({
          plan: p,
          // Preview only. Forward the intended goal to the review actions
          // without replacing the session's last measured objective.
          ...(o.goal || Object.keys(limits).length ? { objective: desired } : {}),
        });
      const choices = p.choices.filter((c) => !opts.strategy || opts.strategy === c.strategy);
      if (!choices.length) throw new Error('Strategy unavailable for this focus');
      const make = async (choice: Choice, scope = p) => {
        if (protectedSource(scope.focus.file))
          throw new Error('Choose an application source file outside test and configuration paths');
        const runtime = s.scan.hot.find((h) => symbolId(h.symbol) === symbolId(scope.focus))?.runtime;
        // A cancelled checkout can have an edit folder but no saved attempt.
        // Leave any such folder untouched when creating another trial.
        let number = s.attempts.length + 1;
        while (existsSync(join(state, 'a' + number)) || s.attempts.some((a) => a.id === 'a' + number))
          number++;
        const a: Attempt = {
          id: 'a' + number,
          objective: s.objective,
          ...(s.reviewPlan ? { reviewPlan: s.reviewPlan } : {}),
          implementation: 'custom',
          focus: scope.focus,
          additional: scope.additional,
          choice,
          runtime,
        };
        const dir = join(state, a.id),
          workspace = join(dir, 'edit');
        mkdirSync(dir, { mode: 0o700 });
        await copy(v, s, workspace, this.progress, this.signal);
        const task = brief(s, a);
        atomic(join(dir, 'TASK.md'), task);
        s.attempts.push(a);
        delete s.undone;
        s.currentAttempt = a.id;
        s.comparison?.push(a.id);
        v.save(s);
        return { a, workspace, task, dir };
      };
      if (command === 'prepare') {
        selectGoal(desired);
        const { a, workspace, task } = await make(choices[0]!);
        return reply({
          attempt: a,
          workspace,
          brief: task,
        });
      }
      const initial = s.attempts.length;
      const priorAxes = s.objectives ?? s.search?.objectives;
      // A forced target can never inherit a winner from a previous run.
      s.comparison = [];
      s.objective = desired;
      if (clock && !o.objectives && !o.goal && s.objectives) clock.search.objectives = s.objectives;
      if (clock || (o.goal && o.goal !== s.objectives?.[0])) s.objectives = clock?.search.objectives;
      s.search = clock && Object.assign(clock.search, desired);
      // A retry cancelled before the first checkout must not replace the
      // earlier search or its report. Changed criteria invalidate old wins.
      const unchanged =
        !isNew &&
        previousReview === s.reviewPlan &&
        current.goal === desired.goal &&
        current.slowdown === desired.slowdown &&
        sameCaps(current, desired) &&
        priorAxes?.join(',') === s.objectives?.join(',');
      const noNewTrial = () => unchanged && s.attempts.length === initial;
      s.memoryEligible = !!clock && isNew && !o.noMemory && flexible(opts, p);
      let todo: Partial<View> = {};
      let candidates = choices.filter((c) => c.available);
      if (!o.agent && p.additional?.length && p.additional.some((x) => !x.rewrite))
        candidates = candidates.slice(0, 1);
      else if (!o.agent && (/\.[cm]?[jt]sx?$/i.test(p.focus.file) || candidates.some((c) => c.rewrite))) {
        const local = candidates.filter((c) => c.rewrite);
        candidates = local.length ? local : candidates.slice(0, 1);
      }
      const selection = candidates.slice(0, o.limit ?? 3);
      if (p.mode === 'auto' && selection.length >= 2) {
        for (const kind of ['local', 'port']) {
          const alternative = candidates.find((c) => c.kind === kind);
          if (alternative && !selection.some((c) => c.kind === kind))
            selection[selection.length - 1] = alternative;
        }
      }
      let queue: Experiment[] = clock
        ? experiments(s.scan, base, opts, p)
        : selection.map((choice) => ({ choice, plan: p }));
      const tried: Experiment[] = [];
      const search = clock?.search;
      if (search) {
        search.available = queue.length;
        if (isNew && !o.noMemory) {
          const order = rankWithMemory(v, s, queue);
          queue = order.queue;
          if (order.memory) search.memory = order.memory;
        }
      }
      try {
        while (queue.length && (!search || tried.length < search.limit)) {
          checkpoint(clock);
          this.signal?.throwIfAborted();
          const trial = queue.shift()!;
          tried.push(trial);
          const { choice } = trial;
          this.progress('Preparing ' + choice.strategy + ' · ' + choice.language);
          const { a, workspace, task, dir } = await make(choice, trial.plan);
          checkpoint(clock);
          const prepared = o.agent || (await recipe(workspace, a));
          checkpoint(clock);
          if (!prepared) {
            if (!todo.workspace) todo = { workspace, brief: task, attempt: a };
            if (choice.kind === 'port' && queue.every((c) => c.choice.kind === 'port')) break;
            if (search && !o.target && !o.agent && !choice.rewrite && !a.focus.file.endsWith('.py')) break;
            continue;
          }
          a.implementation = o.agent ? 'editor' : 'builtin';
          if (search && clock) {
            search.tried++;
            search.elapsed = elapsed(clock);
            v.save(s);
          }
          const rounds = o.agent ? (o.rounds ?? 1) : 1;
          for (let i = 0; i < rounds; i++) {
            if (o.agent) {
              this.progress('Editor · ' + choice.strategy + ' · round ' + (i + 1));
              try {
                await launchEditor(
                  o.agent,
                  workspace,
                  task + (i ? '\nPrevious check failed. ' + a.result?.reason : ''),
                  dir,
                  false,
                  this.signal,
                );
              } catch (e) {
                this.signal?.throwIfAborted();
                a.result = { status: 'rejected', reason: errorText(e) };
                v.save(s);
                break;
              }
            }
            checkpoint(clock);
            await this.verify(s, a, o, clock);
            if (a.result?.status === 'keep') break;
          }
          if (
            search?.autonomous &&
            flexible(opts, p) &&
            a.implementation === 'builtin' &&
            a.result?.status === 'rejected' &&
            s.scan.level === 'replay'
          ) {
            const halves = splitTrial(trial, queue, tried);
            if (halves.length) {
              this.progress('Isolating the edits in the rejected group');
              queue.unshift(...halves);
              search.available += halves.length;
              search.splitTrials = (search.splitTrials ?? 0) + halves.length;
            }
          }
          if (search?.deep && s.scan.level === 'replay' && !queue.length && flexible(opts, p)) {
            const extra = recombine(s.attempts.slice(initial), tried);
            if (extra) {
              queue.push(extra);
              search.available++;
            }
          }
        }
        if (search?.autonomous && !o.agent && !todo.workspace && !best(s)) {
          checkpoint(clock);
          this.signal?.throwIfAborted();
          const next = editorExperiment(s.scan, base, opts, p);
          if (next) {
            this.progress('Preparing one scoped draft for review');
            const { a, workspace, task } = await make(next.choice, next.plan);
            todo = { workspace, brief: task, attempt: a };
          }
        }
        if (search)
          search.stop =
            (!search.tried || search.autonomous) && todo.workspace && !best(s)
              ? 'needs-edit'
              : queue.length
                ? 'limit'
                : 'exhausted';
      } catch (error) {
        if (!clock || !search || !this.signal?.aborted) throw error;
        search.stop = clock.timer.signal.aborted && !clock.user?.aborted ? 'budget' : 'cancelled';
        if (search.stop === 'cancelled') throw error;
        // Never start a checkout after the deadline. A completed draft can
        // still be returned when it was saved before the timer fired.
        const current = currentAttempt(s);
        if (
          !todo.workspace &&
          !o.agent &&
          current &&
          !current.result &&
          current.implementation === 'custom' &&
          s.comparison?.includes(current.id)
        ) {
          const dir = join(state, current.id);
          todo = {
            attempt: current,
            workspace: join(dir, 'edit'),
            brief: readFileSync(join(dir, 'TASK.md'), 'utf8'),
          };
        }
      } finally {
        // Keep the handed-off draft aligned with status and a bare verify.
        // Another locally prepared copy can be newer but unsuitable for this edit.
        if (todo.attempt && !best(s)) s.currentAttempt = todo.attempt.id;
        if (search && clock) {
          search.elapsed = elapsed(clock);
          if (search.stop === 'running') search.stop = 'cancelled';
          if (!noNewTrial()) v.save(s);
        } else if (todo.attempt) v.save(s);
      }
      if (s.attempts.length === initial && search?.stop !== 'budget')
        throw new Error('No selected compiler on PATH. Use plan to inspect requirements.');
      const winner = best(s);
      return reply({
        scan: visibleScan(s.scan),
        plan: p,
        attempts: clock ? s.attempts.slice(initial) : s.attempts,
        ...(!noNewTrial() ? { report: report(s, state, winner?.id) } : {}),
        ...(!winner ? todo : {}),
      });
    };
    return readOnly ? perform() : v.locked(perform);
  }
  private async scan(o: Options, reviewPlan?: ReviewPlan) {
    const v = this.vault;
    const { execution } = await import('./ts/project.js');
    const selected = execution(v.root, o);
    if (selected.script) this.progress('Package script · ' + selected.script + ' in ' + selected.workspace);
    this.progress('Snapshotting project');
    const start = performance.now();
    const { id, base, state, tree, modules, commit } = await snapshot(v, this.progress, this.signal);
    const snap = performance.now();
    try {
      if (reviewPlan) (await import('./checks/plan.js')).assertReview(base, reviewPlan);
      if (o.inputs) {
        const { fromInputs } = await import('./calls/catalog.js');
        fromInputs(base, o);
        selected.argv = [bin, '--case-workload', o.inputs, ...o.argv!];
      }
      // A Node process can drive a component renderer or another language.
      // Explicitly selected non-JS sources need the portable replay route
      // even when the launcher itself has a built-in JS or Python probe.
      const focusedKind = o.focus ? language(o.focus.split('::')[0]!) : undefined;
      const portableTarget = !!(
        o.calls &&
        !o.profileCommand &&
        focusedKind &&
        coverage.callProbes.includes(focusedKind)
      );
      const explicitDriver = o.calls && !o.profileCommand && existsSync(join(base, 'fast-replay.json'));
      const scan = await worker<Scan>(
        {
          op: 'scan',
          jsLinks: modules,
          base,
          state,
          argv: selected.argv,
          workload: o.workload,
          test: selected.test,
          jsBuild: selected.build,
          jsCheck: selected.typecheck,
          jsImports: selected.imports,
          jsConfig: selected.config,
          goal: o.goal === 'memory' ? 'memory' : undefined,
          alloc: o.alloc,
          quick: o.quick,
          whole: o.whole || !!o.inputs || !!explicitDriver,
          portableTarget,
          profileCommand: o.profileCommand,
        },
        this.progress,
        this.signal,
      );
      const measured = performance.now();
      if (o.inputs) scan.command = '--inputs ' + o.inputs + ' -- ' + o.argv!.join(' ');
      integrate(scan, base, o.scenario);
      if (scan.level !== 'replay' && scan.hot.some((h) => /\.cu$/i.test(h.symbol.file))) {
        const { cudaSavings } = await import('./cuda.js');
        const edited = new Set<string>();
        for (const h of scan.hot) {
          const file = h.symbol.file;
          if (!/\.cu$/i.test(file) || edited.has(file) || protectedSource(file)) continue;
          const path = safe(base, file);
          if (statSync(path).size > 65_536) continue;
          const change = cudaSavings(readFileSync(path, 'utf8'));
          if (change) {
            h.rewrites = [change.rule];
            edited.add(file);
          }
        }
        scan.hot.sort((a, b) => Number(!!b.rewrites) - Number(!!a.rewrites));
      }
      if (scan.level === 'replay' && scan.hot.some((h) => h.symbol.file.endsWith('.py'))) {
        this.progress('Checking measured Python functions for local optimizations');
        const { catalogPython } = await import('./python/index.js');
        await catalogPython(scan, base);
      }
      if (scan.built && scan.level === 'replay') {
        this.progress('Resolving generated modules to their TypeScript sources');
        const { mapEmitted } = await import('./ts/emitted.js');
        mapEmitted(scan, base);
      }
      if (scan.hot.some((h) => /\.[cm]?[jt]sx?$/i.test(h.symbol.file))) {
        this.progress('Checking measured functions for local optimizations');
        const { catalog } = await import('./ts/rewrites.js');
        catalog(scan, base);
      }
      if (o.scenario && scan.level === 'workload') {
        const { serviceRewrites } = await import('./service/sqlite.js');
        let remaining = 4_000_000;
        for (const h of scan.hot) {
          if (!/\.[cm]?[jt]s$/i.test(h.symbol.file)) continue;
          const path = safe(base, h.symbol.file);
          const size = statSync(path).size;
          if (size > Math.min(remaining, 500_000)) continue;
          remaining -= size;
          const text = readFileSync(path, 'utf8');
          if (!text.includes('node:sqlite')) continue;
          const rules = serviceRewrites(text);
          if (rules.length) h.rewrites = rules;
        }
        scan.hot.sort((a, b) => Number(!!b.rewrites) - Number(!!a.rewrites));
      }
      scan.phases = {
        snapshotMs: Math.round(snap - start),
        workerMs: Math.round(measured - snap),
        analysisMs: Math.round(performance.now() - measured),
      };
      const s: Session = {
        id,
        engine: version,
        commit,
        modules,
        tree,
        root: v.root,
        created: new Date().toISOString(),
        request: o,
        ...(o.goal || Object.keys(caps(o)).length ? { objective: objective(o) } : {}),
        ...(o.objectives ? { objectives: o.objectives } : {}),
        ...(reviewPlan ? { reviewPlan } : {}),
        execution: selected,
        scan,
        attempts: [],
      };
      if (
        scan.level !== 'replay' &&
        !o.whole &&
        !o.scenario &&
        (o.calls || !scan.hot.some((h) => h.rewrites?.some((rule) => rule.id === 'cuda-buffer')))
      ) {
        const { collect } = await import('./calls/index.js');
        await collect({ vault: v, session: s, progress: this.progress, signal: this.signal });
        scan.phases.analysisMs = Math.round(performance.now() - measured);
      }
      this.signal?.throwIfAborted();
      v.save(s);
      return s;
    } catch (error) {
      let hasBuild = !!selected.build?.length;
      if (!hasBuild && existsSync(join(base, 'fast.toml'))) {
        try {
          hasBuild = /^\s*build\s*=/m.test(readFileSync(join(base, 'fast.toml'), 'utf8'));
        } catch {}
      }
      const diagnosed = diagnoseExcludedProgram(v.root, base, errorText(error), hasBuild);
      await v.discardPending(id).catch(() => {});
      if (diagnosed) throw new Error(diagnosed);
      throw error;
    }
  }
  private async verify(s: Session, a: Attempt, o: Options, clock?: Deadline) {
    const v = this.vault,
      state = v.dir(s.id),
      dir = join(state, a.id);
    const previousPatch = a.patch;
    if (a.result)
      (a.previous ??= []).push({
        at: a.verifiedAt,
        patch: a.patch,
        result: a.result,
        implementation: a.implementation,
      });
    delete a.verifiedAt;
    delete s.undone;
    delete a.result;
    delete a.files;
    delete a.patch;
    delete a.paths;
    v.save(s);
    try {
      this.progress('Checking patch scope');
      const language = targets(join(state, 'base')).find((t) => t.language === a.choice.language);
      const { patch, paths } = v.patch(s, a, language?.extension);
      const key = hash(patch);
      if (previousPatch && previousPatch !== key && !o.agent) a.implementation = 'custom';
      const proof = join(dir, 'proof-' + key.slice(0, 16));
      if (existsSync(proof)) {
        const { renameSync } = await import('node:fs');
        renameSync(proof, proof + '-' + Date.now());
      }
      checkpoint(clock);
      this.progress('Creating the verification and reference copies');
      // These checkouts share a read-only Git object store. Do all disk work
      // before measuring either program, and drain both tasks on failure.
      const baseline = join(dir, 'control-' + nonce());
      const jobs = await Promise.allSettled(
        [proof, baseline].map((dest) => copy(v, s, dest, this.progress, this.signal)),
      );
      for (const job of jobs) if (job.status === 'rejected') throw job.reason;
      checkpoint(clock);
      git(proof, ['apply', '--index', '--whitespace=nowarn', '-'], Buffer.from(patch));
      commit(proof, 'Trial ' + a.id);
      atomic(join(dir, 'change.patch'), patch);
      a.patch = key;
      a.paths = paths;
      if (a.choice.kind === 'port') {
        const target = language;
        if (!target || !paths.some((p) => p.startsWith('native/') && p.endsWith('.' + target.extension)))
          throw new Error('Expected ' + a.choice.language + ' sources under native/');
        a.build =
          o.build ??
          a.build ??
          (existsSync(join(proof, 'native/build.py'))
            ? ['python', 'native/build.py']
            : existsSync(join(proof, 'native/build.mjs'))
              ? ['node', 'native/build.mjs']
              : undefined);
        if (!a.build?.length) throw new Error('A port requires a reproducible build command');
      } else if (o.build?.length) throw new Error('A custom target build is only available in port mode');
      const files: NonNullable<Attempt['files']> = {};
      const seal = (path: string) => {
        const src = safe(join(state, 'base'), path),
          dst = safe(proof, path);
        if (!statSync(dst).isFile()) throw new Error('Expected file ' + path);
        files[path] = [existsSync(src) ? hash(readFileSync(src)) : null, hash(readFileSync(dst))];
      };
      for (const path of paths) seal(path);
      checkpoint(clock);
      if (
        (s.request.whole || s.scan.level === 'workload' || s.scan.callReplay || s.reviewPlan) &&
        !(await import('./regression/python.js')).isolatedPython(v.root, this.signal)
      ) {
        throw new Error(
          'incomplete observation. A Python environment may import a live or editable checkout. Use an isolated installation for this comparison.',
        );
      }
      const calls = s.scan.callReplay
        ? await (
            await import('./calls/index.js')
          ).checkCalls({ vault: v, session: s, progress: this.progress, signal: this.signal }, a, patch)
        : undefined;
      checkpoint(clock);
      const result = await worker<Result>(
        {
          ...request(s, state),
          base: baseline,
          additional: a.additional?.map(({ focus, runtime }) => ({ focus, runtime })),
          op: 'verify',
          graphics: needsGraphics(a.objective ?? inherited(s), s.objectives ?? s.search?.objectives),
          candidate: proof,
          target: a.focus,
          runtimeTarget: a.runtime,
          diff: patch,
          build: a.build,
          runs: o.runs ?? s.request.runs,
          gain: o.gain ?? s.request.gain,
        },
        this.progress,
        this.signal,
      );
      if (result.timing) {
        const { recheckTime } = await import('./calibration.js');
        const extra = recheckTime(result.timing);
        if (extra) result.timing.recheck = extra;
        enforceLimits(a.objective ?? {}, result);
        if (result.status === 'keep' && result.timing.recheck?.agrees === false) {
          result.status = 'inconclusive';
          result.reason =
            'The independent timing check disagrees. Collect more runs before applying this change.';
        }
      }
      if (calls) {
        result.level = 'replay';
        result.replay = calls;
      }
      for (const path of paths)
        if (hash(readFileSync(safe(proof, path))) !== files[path]![1])
          throw new Error('Build changed submitted sources');
      if (a.build) {
        for (const artifact of a.artifacts ?? []) {
          if (!existsSync(join(proof, artifact)) || existsSync(join(state, 'base', artifact)))
            throw new Error('Missing or conflicting build artifact ' + artifact);
          seal(artifact);
        }
      }
      checkpoint(clock);
      if (result.status === 'keep' && s.reviewPlan) {
        this.progress('Running the reviewed project checks');
        const { reviewCandidate } = await import('./checks/review.js');
        result.suite = await reviewCandidate({
          vault: v,
          session: s,
          attempt: a,
          plan: s.reviewPlan,
          proof,
          patch,
          files,
          progress: this.progress,
          signal: this.signal,
        });
        if (result.suite.status !== 'pass') {
          const failed = result.suite.results.filter((r) => r.status !== 'pass').map((r) => r.id);
          result.status = result.suite.status === 'inconclusive' ? 'inconclusive' : 'rejected';
          result.reason = 'Project checks · ' + result.suite.summary + ' (' + failed.join(', ') + ')';
        }
        checkpoint(clock);
        for (const [path, [, digest]] of Object.entries(files))
          if (hash(readFileSync(safe(proof, path))) !== digest)
            throw new Error('Submitted files changed during project checks.');
      }
      a.files = files;
      a.result = result;
    } catch (e) {
      if (this.signal?.aborted) {
        a.result = {
          status: 'inconclusive',
          reason: 'Verification cancelled. The edited copy is available for another check.',
        };
        v.save(s);
        report(s, state, best(s)?.id);
        throw new Error(
          'Verification cancelled. Resume with fast-anything verify --session ' +
            s.id +
            ' --attempt ' +
            a.id,
        );
      }
      const reason = errorText(e);
      const missing =
        /no replayable calls were recorded|unstable or unavailable original|inconclusive replay|incomplete observation|missing or partial write trace|insufficient whole-workload evidence/i;
      a.result = { status: missing.test(reason) ? 'inconclusive' : 'rejected', reason };
    }
    a.verifiedAt = new Date().toISOString();
    this.progress(a.id + ' · ' + a.result.status + ' · ' + a.result.reason.split('\n')[0]);
    v.save(s);
    report(s, state, best(s)?.id);
  }
}
