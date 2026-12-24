import { z } from 'zod';
import { commands, modes } from './meta.js';
export { commands, version, symbolId, modes } from './meta.js';
export type Command = (typeof commands)[number];
export const idSchema = z.string().regex(/^[a-z0-9-]{1,48}$/);
export const runtimeGoal = z.enum(['speed', 'memory', 'cpu', 'gpu', 'vram', 'balanced']);
export const rankingAxis = runtimeGoal.exclude(['balanced']);
export const searchFields = {
  autonomous: z
    .boolean()
    .optional()
    .describe(
      'Try diverse local changes and hand off a scoped draft if none passes. Never applies changes.',
    ),
  noMemory: z
    .boolean()
    .optional()
    .describe('Ignore prior project results when ordering local experiments.'),
  objectives: z
    .array(rankingAxis)
    .min(2)
    .max(5)
    .refine((items) => new Set(items).size === items.length, 'Choose distinct objectives.')
    .optional()
    .describe(
      'Rank verified patches across multiple measurements. The first is the required primary goal.',
    ),
};
export type RuntimeGoal = z.infer<typeof runtimeGoal>;
const artifactPath = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const unitPrice = z.number().finite().min(0).max(1e6);
const durationLimit = z
  .string()
  .max(32)
  .optional()
  .describe('Maximum in every measured run. Include ms or s, e.g. 250ms.');
const byteLimit = z
  .string()
  .max(32)
  .optional()
  .describe('Maximum in every measured run. Include units, e.g. 512MiB, 1GB or 4096B.');
export const capFields = {
  maxTime: durationLimit,
  maxMemory: byteLimit,
  maxCpu: durationLimit,
  maxGpu: durationLimit,
  maxVram: byteLimit,
  maxRead: byteLimit,
  maxWrite: byteLimit,
};
export const artifactFields = {
  artifact: artifactPath.optional(),
  compare: artifactPath.optional(),
  delivery: z.enum(['gzip', 'brotli']).optional(),
  baselineDelivery: z
    .literal('gzip')
    .optional()
    .describe('With brotli, compare against verified on-demand gzip level 9 on the same files.'),
  downloads: z.number().int().positive().max(1e12).optional(),
  pricePerGb: unitPrice.optional(),
  storagePerGb: unitPrice.optional(),
  months: z.number().int().positive().max(1200).optional(),
  currency: z
    .string()
    .regex(/^[a-zA-Z]{3}$/)
    .transform((s) => s.toUpperCase())
    .optional(),
  maxBytes: z.number().int().nonnegative().optional(),
};
export const checkFields = {
  checks: artifactPath.optional().describe('Path to a project check plan. Defaults to fast-checks.json.'),
  only: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
    .optional()
    .describe('Run just this check ID.'),
  dryRun: z.boolean().optional().describe('Read and validate the plan without launching project commands.'),
  planHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe('Require this SHA-256 of the reviewed plan file.'),
};
export const options = z.strictObject({
  ...searchFields,
  ...artifactFields,
  ...capFields,
  ...checkFields,
  session: idSchema.optional(),
  attempt: idSchema.optional(),
  workload: z.string().min(1).optional(),
  script: z.string().min(1).optional(),
  workspace: z.string().min(1).optional(),
  noInfer: z.boolean().optional(),
  argv: z.array(z.string()).optional(),
  whole: z.boolean().optional(),
  calls: z.boolean().optional(),
  language: z.string().trim().min(1).max(256).optional(),
  inputs: z.string().min(1).max(1000).optional(),
  profileCommand: z.array(z.string()).min(1).optional(),
  test: z.array(z.string()).optional(),
  mode: z.enum(modes).optional(),
  target: z
    .string()
    .regex(/^[a-z][a-z0-9+-]*$/)
    .optional(),
  focus: z.string().min(1).optional(),
  also: z.array(z.string().min(1)).min(1).max(7).optional(),
  bundle: z.boolean().optional(),
  runs: z.number().int().min(3).max(100).optional(),
  gain: z.number().min(0).lt(1).optional(),
  agent: z.string().min(1).optional(),
  rounds: z.number().int().min(1).max(4).optional(),
  strategy: z.string().optional(),
  alloc: z.boolean().optional(),
  quick: z.boolean().optional(),
  deep: z.boolean().optional(),
  budget: z.number().int().min(1).max(86400).optional(),
  goal: z.enum([...runtimeGoal.options, 'size', 'cost']).optional(),
  scenario: z.string().min(1).optional(),
  base: z.string().min(1).optional(),
  head: z.string().min(1).optional(),
  slowdown: z.number().finite().min(0).optional(),
  growth: z.number().finite().min(0).optional(),
  resident: z.boolean().optional(),
  steps: z.number().int().min(1).max(32).optional(),
  timeout: z.number().int().min(1).max(3600).optional(),
  build: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(10).optional(),
});
export type Options = z.infer<typeof options>;
export type Mode = (typeof modes)[number];
export type SymbolRef = { file: string; name: string; line: number };
export type Rewrite = { id: string; title: string; strategy: string; line: number; reason: string };
export type Hot = {
  sampled?: boolean;
  rewrites?: Rewrite[];
  runtime?: SymbolRef;
  mapping?: 'sourcemap' | 'tsconfig';
  symbol: SymbolRef;
  self: number;
  total: number;
  share: number;
  calls: number | null;
  distinct: number | null;
  pure: boolean;
  known: boolean;
};
export type Link = { symbol: SymbolRef; seconds: number };
export type Facts = {
  endLine: number;
  parameters: string[];
  async: boolean;
  generator: boolean;
  effects: string[];
  patterns: { kind: string; line: number }[];
  imports: { module: string; file: string | null }[];
  sites: { name: string; target: string | null; line: number; loopDepth: number; awaited: boolean }[];
  callers: Link[];
  callees: Link[];
  io: { kind: string; line: number | null; count: number; seconds: number; distinct: number | null }[];
  allocation: { bytes: number; count: number } | null;
};
export type Opportunity = {
  operation?: {
    profileShare: number;
    callee: SymbolRef;
    calleeShare: number;
    site?: { line: number; loopDepth: number };
    experiment: string;
    validation: string;
  };
  focus: SymbolRef;
  kind: string;
  share: number;
  selfShare: number;
  evidence: string;
  suggestion: string;
  caution: string;
  rewrite?: Rewrite;
};
export type FocusContext = {
  level: Scan['level'];
  quick: boolean;
  opportunity: Opportunity;
  measured: { self: number; total: number; calls: number | null; distinct: number | null } | null;
  runtime?: SymbolRef;
  facts?: Facts;
  checks: string[];
  constraints: string[];
  alternatives: Opportunity[];
};
export type Issue = {
  blockers?: string[];
  locations?: { file: string; line: number; end_line: number; note: string }[];
  id: string;
  kind: string;
  title: string;
  targets: SymbolRef[];
  share: number;
  strategies: string[];
  portable: boolean;
  evidence: { label: string; value: string }[];
  risk: string;
};
export type Scan = {
  callReplay?: {
    target: SymbolRef;
    adapter: string;
    recorded: number;
    provided: number;
    distinct: number;
    observedSeconds?: number;
  };
  index?: {
    parsed: number;
    reused: number;
    removed: number;
    seconds: number;
    cache: 'cold' | 'warm' | 'rebuilt' | 'unavailable';
  };
  phases?: { snapshotMs: number; workerMs: number; analysisMs: number };
  quick?: boolean;
  stdoutPolicy?: { mode: 'ignore' } | { mode: 'filtered'; patterns: number };
  stdoutChecks?: Partial<Record<'baseline' | 'profile' | 'census', boolean>>;
  checks?: string[];
  links?: Record<string, Facts>;
  opportunities?: Opportunity[];
  built?: boolean;
  level: 'replay' | 'profile' | 'workload';
  profileArgv?: string[];
  functions?: unknown[];
  files: number;
  symbols: number;
  languages: string[];
  seconds: number;
  command: string;
  workload: string;
  probes: number;
  notes: string[];
  issues: Issue[];
  hot: Hot[];
  flame: [string[], number][];
  ports: boolean;
  tests: boolean;
  runs: number;
  gain: number;
};
export type Choice = {
  rewrite?: Rewrite;
  strategy: string;
  language: string;
  reason: string;
  available: boolean;
  tool?: string;
  kind: 'local' | 'port';
};
export type ExtraTarget = { focus: SymbolRef; runtime?: SymbolRef; rewrite?: Rewrite };
export type Plan = {
  additional?: ExtraTarget[];
  mode: Mode;
  focus: SymbolRef;
  reason: string;
  share: number;
  choices: Choice[];
  warnings: string[];
  advice?: { strategy: string; reason: string };
};
export type Timing = {
  limits?: import('./limits.js').LimitReport;
  recheck?: import('./calibration.js').Recheck;
  goal?: RuntimeGoal;
  resources?: import('./measurements.js').Comparison;
  maxSlowdown?: number;
  before: number;
  after: number;
  speedup: number;
  noise: number;
  low: number;
  high: number;
  memoryRatio: number | null;
  minGain: number;
  // Runs per side at the first reading, when a close result was extended once.
  extendedFrom?: number;
  samples: { base: number[]; trial: number[]; control: number[] };
};
export type Result = {
  testCounts?: { runner: string; before: number; after: number | null };
  suite?: import('./checks/index.js').CheckReport;
  level?: 'replay' | 'workload';
  status: 'keep' | 'rejected' | 'inconclusive';
  reason: string;
  timing?: Timing;
  replay?: ReplayCounts & { targets?: { source: string; runtime: string; counts: ReplayCounts }[] };
  checks?: string[];
  writes?: number;
  observed?: { stdout: 'ignored' | 'empty' | 'filtered' | 'exact'; files: number; state: number };
};
export type ReplayCounts = {
  capture?: {
    tests: 'passed' | 'failed' | 'omitted';
    targets: {
      target: string;
      callsSeen: number;
      visible: number;
      heldOut: number;
      fromTests: number;
      unusable: number;
    }[];
  };
  adapter?: string;
  provided?: number;
  buildFlags?: string[];
  witnesses?: number;
  witnessMix?: { recorded: number; test: number; edge: number; fuzz: number; raised: number };
  mutations?: {
    id: string;
    kind: string;
    line: number;
    status: 'caught' | 'survived' | 'inconclusive';
    tried: number;
    origin?: 'recorded' | 'test' | 'edge' | 'fuzz';
    mismatch?: 'result' | 'exception' | 'mutation' | 'effects' | 'timeout' | 'crash';
  }[];
  recorded: number;
  heldOut: number;
  generated: number;
  skipped: number;
  caught: number;
  mutants: number;
};
export type Attempt = {
  reviewPlan?: ReviewPlan;
  objective?: Objective;
  implementation?: 'builtin' | 'custom' | 'editor';
  additional?: ExtraTarget[];
  runtime?: SymbolRef;
  id: string;
  focus: SymbolRef;
  choice: Choice;
  artifacts?: string[];
  build?: string[];
  result?: Result;
  verifiedAt?: string;
  previous?: { at?: string; patch?: string; result: Result; implementation?: Attempt['implementation'] }[];
  patch?: string;
  paths?: string[];
  files?: Record<string, [string | null, string | null]>;
};
export type Objective = { goal: RuntimeGoal; slowdown?: number } & import('./limits.js').Caps;
export type ReviewPlan = {
  checks: string;
  planHash: string;
  steps: { id: string; kind: import('./checks/plan.js').CheckKind }[];
  inputs: { path: string; digest: string }[];
};
export type Search = import('./limits.js').Caps & {
  objectives?: z.infer<typeof rankingAxis>[];
  memory?: import('./performance-memory.js').PerformanceMemory;
  autonomous?: boolean;
  splitTrials?: number;
  reviewPlan?: ReviewPlan;
  slowdown?: number;
  goal: RuntimeGoal;
  budget: number;
  limit: number;
  deep: boolean;
  available: number;
  tried: number;
  elapsed: number;
  stop: 'running' | 'exhausted' | 'budget' | 'limit' | 'needs-edit' | 'cancelled';
};
export type Session = {
  engine?: string;
  memoryEligible?: boolean;
  objectives?: Search['objectives'];
  reviewPlan?: ReviewPlan;
  objective?: Objective;
  callDigest?: string;
  search?: Search;
  execution?: import('./ts/project.js').Execution;
  modules?: string[];
  id: string;
  root: string;
  created: string;
  commit: string;
  tree: string;
  request: Options;
  scan: Scan;
  attempts: Attempt[];
  // The chosen draft can precede later automatic trials. Preserve chronological order.
  currentAttempt?: string;
  comparison?: string[];
  delivery?: { attempt: string; patch: string; operation: 'apply' | 'undo' };
  applied?: string;
  undone?: string;
};
export type Progress = (message: string) => void;
export type Outcome =
  | 'running'
  | 'ready'
  | 'needs-input'
  | 'measured'
  | 'planned'
  | 'needs-edit'
  | 'verified'
  | 'rejected'
  | 'inconclusive'
  | 'applied'
  | 'undone'
  | 'ok';
export type Action = {
  command: Command;
  title: string;
  effect: 'read' | 'run' | 'stage' | 'apply' | 'undo';
  tool: string;
  args: Options;
  argv: string[];
};
export type View = {
  currentAttempt?: string;
  decision?: import('./decision.js').Decision;
  architecture?: import('./architecture.js').Architecture;
  tradeoffs?: import('./tradeoffs.js').Tradeoffs;
  reviewPlan?: ReviewPlan;
  check?: import('./checks/index.js').CheckReport;
  checkPlan?: string;
  size?: import('./size/index.js').SizeReport;
  objective?: Objective;
  resources?: import('./measurements.js').ResourceReport;
  leaks?: import('./leaks/index.js').LeakReport;
  search?: Search;
  service?: import('./service/index.js').ServiceReport;
  regression?: import('./regression/index.js').RegressionResult;
  studio?: { path: string; sessions: number; verified: number; checks: number; skipped: number };
  outcome?: Outcome;
  busy?: boolean;
  summary?: string;
  actions?: Action[];
  delivery?: Session['delivery'];
  applied?: string;
  undone?: string;
  project?: import('./ts/project.js').Inspection;
  execution?: import('./ts/project.js').Execution;
  support?: typeof import('./languages.js').coverage;
  languageSupport?: ReturnType<typeof import('./languages.js').languageInfo>;
  action: string;
  context?: FocusContext;
  session?: string;
  root?: string;
  scan?: Scan;
  plan?: Plan;
  attempt?: Attempt;
  attempts?: Attempt[];
  winner?: string;
  workspace?: string;
  brief?: string;
  diff?: string;
  draftChanged?: boolean;
  report?: string;
  message?: string;
  tools?: Record<string, string | null>;
  history?: { id: string; command: string; created: string; verdict: string }[];
  next?: string;
};
