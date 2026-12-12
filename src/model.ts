import { z } from 'zod';
import { commands, modes } from './meta.js';
export { commands, version, symbolId, modes } from './meta.js';
export type Command = (typeof commands)[number];
export const idSchema = z.string().regex(/^[a-z0-9-]{1,48}$/);
export const options = z.strictObject({
  session: idSchema.optional(),
  attempt: idSchema.optional(),
  workload: z.string().min(1).optional(),
  script: z.string().min(1).optional(),
  workspace: z.string().min(1).optional(),
  noInfer: z.boolean().optional(),
  argv: z.array(z.string()).optional(),
  whole: z.boolean().optional(),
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
  buildFlags?: string[];
  witnesses?: number;
  recorded: number;
  heldOut: number;
  generated: number;
  skipped: number;
  caught: number;
  mutants: number;
};
export type Attempt = {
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
export type Session = {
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
  comparison?: string[];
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
  outcome?: Outcome;
  busy?: boolean;
  summary?: string;
  actions?: Action[];
  applied?: string;
  undone?: string;
  project?: import('./ts/project.js').Inspection;
  execution?: import('./ts/project.js').Execution;
  support?: typeof import('./languages.js').coverage;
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
