import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ReviewPlan } from '../model.js';
import { z } from 'zod';
import { capFields, checkFields, options, runtimeGoal, type Options } from '../model.js';
import { caps } from '../limits.js';
import { resourceGoal } from '../regression/resources.js';
import { validateRevision } from '../regression/git.js';
import { leakTarget } from '../leaks/job.js';
import { projectPath } from '../size/inventory.js';
import { hash, errorText } from '../system.js';
import { safe } from '../workspace.js';
import { execution } from '../ts/project.js';

const s = options.shape;
const id = checkFields.only.unwrap();
const name = z
  .string()
  .regex(/^[^\x00-\x1f\x7f]+$/)
  .regex(/\S/);
const args = z.tuple([name]).rest(z.string().regex(/^[^\0]*$/));
const workload = {
  argv: args.optional(),
  script: name.optional(),
  workload: name.optional(),
  workspace: name.optional(),
  scenario: name.optional(),
  noInfer: s.noInfer,
  runs: s.runs,
};
const step = z.discriminatedUnion('kind', [
  z.strictObject({
    id,
    kind: z.literal('resources'),
    ...workload,
    ...capFields,
  }),
  z.strictObject({
    id,
    kind: z.literal('size'),
    artifact: s.artifact.unwrap(),
    maxBytes: s.maxBytes.unwrap(),
  }),
  z.strictObject({
    id,
    kind: z.literal('leaks'),
    scenario: name.optional(),
    focus: name.optional(),
    inputs: name.optional(),
    resident: s.resident,
    timeout: s.timeout,
  }),
  z.strictObject({
    id,
    kind: z.literal('guard'),
    ...workload,
    test: args.optional(),
    build: args.optional(),
    base: name.optional(),
    head: name.optional(),
    goal: runtimeGoal.exclude(['balanced']).optional(),
    slowdown: s.slowdown,
    growth: s.growth,
    timeout: s.timeout,
  }),
]);
const plan = z.strictObject({ schema: z.literal(1), checks: z.array(step).min(1).max(64) });
export type Step = z.infer<typeof step>;
export type CheckKind = Step['kind'];

function validate(root: string, entry: Step) {
  if (entry.kind === 'size') {
    projectPath(root, entry.artifact);
    return;
  }
  if (entry.scenario) safe(root, entry.scenario);
  if (entry.kind === 'leaks') {
    if (!!entry.focus !== !!entry.inputs || (entry.focus && (entry.scenario || entry.resident)))
      throw new Error('Use focus and inputs together for a function, or scenario for a service.');
    if (entry.focus && entry.inputs) {
      const [file, fn, extra] = entry.focus.split('::');
      if (!file || !fn || extra !== undefined || !leakTarget.safeParse({ file, name: fn }).success)
        throw new Error('Use file::function with a Node or Python module and a valid identifier.');
      safe(root, file);
      safe(root, entry.inputs);
    }
    return;
  }
  const sources = [entry.argv, entry.script, entry.workload, entry.scenario].filter(Boolean).length;
  if (sources !== 1) throw new Error('Choose exactly one of argv, script, workload or scenario.');
  if (entry.workspace && !entry.script) throw new Error('Choose a workspace with a package script.');
  if (
    entry.workspace &&
    (win32.isAbsolute(entry.workspace) ||
      entry.workspace.includes(':') ||
      entry.workspace.split(/[\\/]/).includes('..'))
  )
    throw new Error('Choose a project workspace by relative path or package name.');
  if (entry.kind === 'resources') {
    if (!Object.keys(caps(entry)).length)
      throw new Error('Set at least one resource limit, such as maxTime or maxMemory.');
  } else {
    if (entry.base) validateRevision(entry.base);
    if (entry.head) validateRevision(entry.head);
    resourceGoal(entry.goal, entry.growth);
  }
}

// Read the plan once. Never infer a different command if the requested file or
// check is missing. Validate all declarations, even when running just one row.
export function readPlan(root: string, input: Options) {
  const flags = z.strictObject(checkFields).parse(input);
  const path = (flags.checks ?? 'fast-checks.json').replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  const file = safe(root, path);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info)
    throw new Error('Check plan not found. Add ' + path + ' or choose a project file with --checks.');
  if (!info.isFile() || info.size > 1048576) throw new Error('Use a regular check plan file up to 1 MiB.');
  const bytes = readFileSync(file);
  const planHash = hash(bytes);
  if (flags.planHash && flags.planHash !== planHash)
    throw new Error('Check plan changed after review. Use check --dry-run to review it again.');
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid check plan. Use a UTF-8 JSON object in ' + path + '.');
  }
  const parsed = plan.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0]!;
    throw new Error('Invalid check plan at ' + (first.path.join('.') || path) + '. ' + first.message);
  }
  const seen = new Set<string>();
  for (const item of parsed.data.checks) {
    if (seen.has(item.id))
      throw new Error('Duplicate check ID ' + item.id + '. Each check needs a unique ID.');
    seen.add(item.id);
    try {
      validate(root, item);
    } catch (error) {
      throw new Error('Invalid check ' + item.id + '. ' + errorText(error));
    }
  }
  const selected = parsed.data.checks.filter((row) => !flags.only || row.id === flags.only);
  if (!selected.length)
    throw new Error('Unknown check ID ' + flags.only + '. Use check --dry-run to list the checks.');
  return {
    path: path.startsWith('-') ? './' + path : path,
    planHash,
    only: flags.only,
    dryRun: flags.dryRun ?? false,
    selected,
  };
}

// The CLI hash binds the reviewed JSON. The snapshot also binds named cases,
// service scenarios and launch configuration for the lifetime of a session.
export function pinReview(root: string, input: Pick<Options, 'checks' | 'planHash'>): ReviewPlan {
  const { checks, planHash } = input;
  if (!checks || !planHash)
    throw new Error('Use --checks PATH together with --plan-hash HASH from check --dry-run.');
  const { path, selected } = readPlan(root, { checks, planHash });
  const files = new Set<string>();
  const include = (name: string, required = true) => {
    const file = name.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
    if (required || existsSync(safe(root, file))) files.add(file);
  };
  for (const step of selected) {
    if (step.kind === 'guard' && (step.base || step.head))
      throw new Error(
        'Invalid check ' +
          step.id +
          '. Omit base and head. Optimize compares the original snapshot to the patch.',
      );
    if (step.kind === 'size') continue;
    if (step.scenario) include(step.scenario);
    if (step.kind === 'leaks') {
      if (step.inputs) include(step.inputs);
      else if (!step.scenario) {
        include('fast-leaks.json', false);
        include('fast-service.json', false);
      }
    } else {
      include('fast.toml', false);
      include('package.json', false);
      include('pnpm-workspace.yaml', false);
      // Resolve an npm name, a script selected by name or a workspace
      // launch flag exactly as the eventual paired run will.
      if (!step.scenario) {
        const launch = execution(root, step);
        if (launch.workspace && launch.workspace !== '.') include(launch.workspace + '/package.json');
        if (launch.config) include(launch.config);
      }
    }
  }
  let remaining = 32 * 1024 * 1024;
  const inputs = [...files].sort().map((path) => {
    const file = safe(root, path);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > remaining)
      throw new Error(
        'Reviewed check inputs must be regular snapshot files up to 32 MiB in total. Check ' + path + '.',
      );
    remaining -= info.size;
    return { path, digest: hash(readFileSync(file)) };
  });
  return { checks: path, planHash, inputs, steps: selected.map(({ id, kind }) => ({ id, kind })) };
}

export function assertReview(root: string, expected: ReviewPlan) {
  const actual = pinReview(root, expected);
  if (!isDeepStrictEqual(actual, expected))
    throw new Error(
      'A reviewed check input changed or is absent from the snapshot. Review the project and rescan.',
    );
}
