import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { version, options, type Command, type Options } from './model.js';
import { Engine } from './engine.js';
import { problem } from './problems.js';
import { compact, forProject } from './guidance.js';

export async function serve(root: string) {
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
  const add = (cmd: Command, description: string, inputSchema: z.ZodRawShape, readOnlyHint = false) => {
    server.registerTool(
      'fast_' + cmd,
      {
        description,
        inputSchema: { ...inputSchema, compact: brief },
        annotations: {
          readOnlyHint,
          destructiveHint: cmd === 'apply' || cmd === 'undo',
          openWorldHint: !readOnlyHint,
        },
      },
      async (params, extra) => {
        try {
          const { compact: small, ...input } = params;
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
          const view = forProject(await engine.execute(cmd, input as Options), engine.vault.root, true);
          const result = JSON.parse(JSON.stringify({ schema: 1, ...(small ? compact(view) : view) }));
          if (result.scan) delete result.scan.flame;
          const text = JSON.stringify(result);
          return {
            content: [{ type: 'text' as const, text }],
            structuredContent: result,
            isError: cmd === 'verify' && view.attempt?.result?.status === 'rejected',
          };
        } catch (e) {
          const failure = problem(e);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(failure) }],
            structuredContent: failure,
            isError: true,
          };
        }
      },
    );
  };
  add('doctor', 'Inspect the local runtime and compiler inventory.', {}, true);
  add('languages', 'Show profiling adapters and available port toolchains.', {}, true);
  add(
    'inspect',
    'Discover workloads and package scripts in this project, including npm and pnpm workspaces. Runs no scripts.',
    {},
    true,
  );
  add('history', 'List recent session IDs in this project.', {}, true);
  add(
    'scan',
    'Run a trusted project workload in a copy. Accepts argv or fast.toml workload. Returns a session ID.',
    {
      argv: s.argv,
      script: s.script,
      workspace: s.workspace,
      noInfer: s.noInfer,
      workload: s.workload,
      test: s.test,
      alloc: s.alloc,
      quick: s.quick.describe(
        'Sample only executed source paths and skip argument counts. JS, TS or Python only.',
      ),
      whole: s.whole,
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
    'Rank strategies by measured cost, project constraints and toolchains. A target restricts port choices.',
    { ...resume, ...strategy },
    true,
  );
  add(
    'prepare',
    'Create a fresh isolated checkout and return a focused editing brief. Edit only that workspace.',
    { ...resume, ...strategy, strategy: s.strategy },
  );
  add(
    'verify',
    'Check a saved trial against the unmodified snapshot, replay, outputs, writes and interleaved timing. gain is a fraction.',
    { ...trial, ...timing, build: s.build },
  );
  add(
    'go',
    'Run local deterministic optimizations or prepare a work area. Never invokes an external AI editor.',
    {
      ...resume,
      ...strategy,
      ...timing,
      argv: s.argv,
      script: s.script,
      workspace: s.workspace,
      noInfer: s.noInfer,
      workload: s.workload,
      limit: s.limit,
      strategy: s.strategy,
      test: s.test,
      alloc: s.alloc,
      whole: s.whole,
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
  await server.connect(new StdioServerTransport());
}
