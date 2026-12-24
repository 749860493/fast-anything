import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, ToolSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  version,
  options,
  runtimeGoal,
  artifactFields,
  capFields,
  checkFields,
  searchFields,
  type Command,
  type Options,
} from './model.js';
import { Engine } from './engine.js';
import { problem } from './problems.js';
import { compact, forProject } from './guidance.js';
import { mapMcpActions, mcpAliases } from './mcp-routes.js';

export async function serve(root: string, legacy = false) {
  const server = new McpServer({ name: 'fast-anything', version });
  const brief = z
    .boolean()
    .optional()
    .describe('Return a compact result with actions, trial IDs and the most relevant evidence.');
  const s = options.shape;
  const resume = { session: s.session };
  const trial = { ...resume, attempt: s.attempt };
  const strategy = { mode: s.mode, target: s.target, focus: s.focus, also: s.also, bundle: s.bundle };
  const timing = { runs: s.runs, gain: s.gain };
  const objective = {
    ...capFields,
    goal: runtimeGoal
      .optional()
      .describe(
        'Choose speed, balanced, memory, cpu, gpu or vram. A resumed trial keeps its original goal unless you specify another.',
      ),
    slowdown: s.slowdown.describe(
      'For memory, cpu, gpu or vram goals, maximum elapsed time increase as a fraction. Default 0.05.',
    ),
  };
  const command = {
    argv: s.argv,
    workload: s.workload,
    script: s.script,
    workspace: s.workspace,
    noInfer: s.noInfer,
    test: s.test,
    scenario: s.scenario,
  };
  const compare = {
    ...command,
    build: s.build,
    runs: s.runs,
    base: s.base,
    head: s.head,
    timeout: s.timeout,
    goal: runtimeGoal
      .exclude(['balanced'])
      .optional()
      .describe('Check elapsed time and, optionally, memory, cpu, gpu or vram.'),
    growth: s.growth.describe(
      'Additional resource growth allowed as a fraction. Default 0.05. Requires a resource goal.',
    ),
    slowdown: s.slowdown.describe('Fractional slowdown allowed. 0.05 means five percent.'),
  };
  const definitions = new Map<
    Command,
    { description: string; schema: z.ZodObject; readOnlyHint: boolean }
  >();
  const add = (cmd: Command, description: string, fields: z.ZodRawShape, readOnlyHint = false) => {
    const schema = z.strictObject({ ...fields, compact: brief });
    definitions.set(cmd, {
      description,
      readOnlyHint,
      schema:
        cmd === 'optimize'
          ? schema.refine((value) => Object.hasOwn(value, 'checks') === Object.hasOwn(value, 'planHash'), {
              message: 'Provide checks and planHash together to use a reviewed plan.',
            })
          : schema,
    });
  };
  const catalog: Tool[] = [];
  function register(primary: Command) {
    const name = 'fast_' + primary;
    const spec = definitions.get(primary)!;
    const commands = [primary];
    if (!legacy) for (const [alias, owner] of mcpAliases) if (owner === primary) commands.push(alias);
    const readOnlyHint = commands.every((cmd) => definitions.get(cmd)!.readOnlyHint);
    const annotations = {
      readOnlyHint,
      destructiveHint: commands.some((cmd) => cmd === 'apply' || cmd === 'undo'),
      openWorldHint: !readOnlyHint,
    };
    let inputSchema = spec.schema;
    let description = spec.description;
    if (commands.length > 1) {
      // Clients need a flat object for discovery. The primary schema supplies
      // shared fields (guard's optional base and optimize's wider goal enum).
      const fields: z.ZodRawShape = Object.assign(
        {},
        ...commands.toReversed().map((cmd) => definitions.get(cmd)!.schema.shape),
      );
      const action = z.enum(commands).default(primary);
      inputSchema = z
        .strictObject({ action, ...fields })
        .superRefine(({ action: selected, ...args }, ctx) => {
          const checked = definitions.get(selected)!.schema.safeParse(args);
          if (!checked.success) {
            for (const issue of checked.error.issues)
              ctx.addIssue({ code: 'custom', path: issue.path, message: selected + ' · ' + issue.message });
          }
        });
      description = commands
        .map(
          (cmd) => cmd + (cmd === primary ? ' (default)' : '') + ' · ' + definitions.get(cmd)!.description,
        )
        .join('\n');
    }
    const registered = server.registerTool(
      name,
      { description, inputSchema, annotations },
      async (params, extra) => {
        try {
          const { compact: small, action, ...input } = params;
          const cmd = (action ?? primary) as Command;
          const token = extra._meta?.progressToken;
          let count = 0;
          const update = (message: string) => {
            if (token === undefined || extra.signal.aborted) return;
            void extra
              .sendNotification({
                method: 'notifications/progress',
                params: {
                  progressToken: token,
                  progress: ++count,
                  message: message.slice(0, 320),
                },
              })
              .catch(() => {});
          };
          const engine = new Engine(root, update, extra.signal);
          const project = forProject(
            await engine.execute(cmd, input as Options),
            engine.vault.root,
            true,
            legacy,
          );
          const view = mapMcpActions(project, legacy);
          const result = JSON.parse(JSON.stringify({ schema: 1, ...(small ? compact(view) : view) }));
          if (result.scan) delete result.scan.flame;
          const text = JSON.stringify(result);
          return {
            content: [{ type: 'text' as const, text }],
            structuredContent: result,
            isError:
              view.check?.status === 'error' ||
              (cmd === 'verify' && view.attempt?.result?.status === 'rejected') ||
              view.regression?.status === 'mismatch',
          };
        } catch (e) {
          const failure = problem(e, (params as { action?: string }).action ?? primary);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(failure) }],
            structuredContent: failure,
            isError: true,
          };
        }
      },
    );
    if (!legacy && !mcpAliases.has(primary)) {
      catalog.push(
        ToolSchema.parse({
          name,
          description,
          annotations,
          execution: registered.execution,
          inputSchema: z.toJSONSchema(inputSchema, { target: 'draft-7', io: 'input' }),
        }),
      );
    }
  }
  add('doctor', 'Inspect the local runtime and compiler inventory.', {}, true);
  add(
    'languages',
    'Show verification support and tools on PATH. Filter by language name or extension.',
    { language: s.language },
    true,
  );
  add(
    'inspect',
    'Discover workloads and package scripts in this project, including npm and pnpm workspaces. Runs no scripts.',
    {},
    true,
  );
  add('history', 'List recent session IDs in this project.', {}, true);
  add(
    'check',
    'Preview a project check plan with dryRun:true. Run it only in a trusted project. Tests build size, resource limits, retained memory and Git regressions. Use planHash from the preview to pin the plan file. Never applies patches.',
    checkFields,
  );
  const { artifact, compare: priorArtifact, delivery, baselineDelivery, ...rates } = artifactFields;
  add(
    'size',
    'Audit a build file or directory inside this project without running code. Compare logical bytes, duplicates, optional byte limit and estimated costs using your own rates per decimal GB.',
    {
      artifact: artifact.unwrap(),
      compare: priorArtifact,
      ...rates,
    },
    true,
  );
  add('studio', 'Build a local offline dashboard of recent scans, comparisons and verified patches.', {});
  add(
    'resources',
    'Run a trusted workload in a copy. Measure elapsed time, memory, CPU, I/O and process GPU readings where available. Checks repeatable outputs.',
    {
      ...capFields,
      argv: s.argv,
      workload: s.workload,
      script: s.script,
      workspace: s.workspace,
      noInfer: s.noInfer,
      scenario: s.scenario,
      runs: s.runs,
    },
  );
  add(
    'leaks',
    'Repeat a trusted function or local service in two copies. Look for retained memory after garbage collection in Node or Python, or process memory growth in a directly launched service.',
    {
      focus: s.focus,
      inputs: s.inputs.describe('JSON file of 1–16 distinct arrays of function arguments.'),
      scenario: s.scenario,
      timeout: s.timeout,
      resident: s.resident.describe(
        'Measure OS memory for the direct server process. Use with scenario. This can include caches and allocator retention.',
      ),
    },
  );
  add(
    'service',
    'Launch a trusted local server and measure a loopback HTTP scenario. Defaults to fast-service.json.',
    { scenario: s.scenario },
  );
  add(
    'guard',
    'Compare a trusted working tree against a Git baseline or compare two commits. Returns a regression verdict.',
    compare,
  );
  add(
    'investigate',
    'Locate an elapsed time or resource regression on the first-parent Git history. Set base to a known good revision.',
    { ...compare, base: s.base.unwrap(), steps: s.steps },
  );
  add(
    'optimize',
    'Search a trusted workload for verified fixes in copies. Supply checks and planHash together to pin a reviewed plan. Never applies patches or calls an AI editor.',
    {
      ...searchFields,
      checks: checkFields.checks,
      planHash: checkFields.planHash,
      ...command,
      ...resume,
      ...strategy,
      ...timing,
      quick: s.quick,
      deep: s.deep,
      limit: s.limit,
      alloc: s.alloc,
      ...objective,
      goal: s.goal.describe(
        'For size or cost provide artifact instead of a workload. Repacking or optional delivery compression writes verified copies only. Other goals use a measured command.',
      ),
      artifact,
      delivery,
      baselineDelivery,
      ...rates,
      budget: s.budget.describe('Total optimization budget in seconds, default 300.'),
      profileCommand: s.profileCommand,
      whole: s.whole,
      calls: s.calls,
      inputs: s.inputs,
      strategy: s.strategy,
    },
  );
  add(
    'scan',
    'Run a trusted project workload in a copy. Accepts argv or fast.toml workload. Returns a session ID.',
    {
      ...command,
      alloc: s.alloc,
      focus: s.focus,
      quick: s.quick.describe(
        'Sample only executed source paths and skip argument counts. JS, TS or Python only.',
      ),
      whole: s.whole,
      calls: s.calls,
      inputs: s.inputs,
      profileCommand: s.profileCommand,
    },
  );
  add(
    'context',
    'Read one measured hotspot from a saved session. Explain dependencies, callers, effects, suggested experiments and checks. No execution.',
    { ...trial, focus: s.focus },
    true,
  );
  add(
    'plan',
    'Preview strategies for an existing scan. A memory goal prioritizes removing temporary storage. Trial limits carry over in the returned actions.',
    { ...resume, ...strategy, ...objective },
    true,
  );
  add(
    'prepare',
    'Create a fresh isolated checkout and return a focused editing brief. Edit only that workspace.',
    { ...resume, ...strategy, ...objective, strategy: s.strategy },
  );
  add(
    'verify',
    'Check a saved trial against the unmodified snapshot, replay, outputs, writes and interleaved timing. gain is a fraction.',
    { ...trial, ...timing, ...objective, build: s.build },
  );
  add(
    'go',
    'Run local deterministic optimizations or prepare a work area. Never invokes an external AI editor.',
    {
      ...resume,
      ...strategy,
      ...timing,
      ...command,
      ...objective,
      limit: s.limit,
      strategy: s.strategy,
      alloc: s.alloc,
      whole: s.whole,
      calls: s.calls,
      inputs: s.inputs,
      profileCommand: s.profileCommand,
    },
  );
  add('status', 'Resume a session and inspect measured findings and proof status.', resume, true);
  add('diff', 'Preview the trial patch. Defaults to the winner.', trial, true);
  add('report', 'Write a self-contained HTML and Markdown comparison report.', resume);
  add('apply', 'Apply the verified winner to this project when requested. Checks for drift.', {
    session: s.session.unwrap(),
    attempt: s.attempt,
  });
  add('undo', 'Reverse a previous application after checking local file contents.', {
    session: s.session.unwrap(),
  });
  for (const cmd of definitions.keys()) register(cmd);
  // Keep the SDK call handler for every original name, including aliases in
  // saved clients. Only discovery changes in the default catalog.
  if (!legacy) server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: catalog }));
  await server.connect(new StdioServerTransport());
}
