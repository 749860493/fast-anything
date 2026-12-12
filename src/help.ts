import { commands, version } from './meta.js';
import type { Command } from './model.js';

type HelpTopic = Command | 'mcp';
type Guide = {
  title: string;
  usage: string;
  examples?: string[];
  impact: 'read' | 'stage' | 'run' | 'apply' | 'undo';
  options?: string[];
};
const source = ['workload', 'script', 'workspace', 'no-infer', 'test', 'whole', 'profile-command', 'alloc'];
const choice = ['auto', 'native', 'port', 'focus', 'also', 'bundle', 'target', 'strategy'];
const review = ['session', 'attempt'];
const timing = ['runs', 'gain'];
const topics: Record<HelpTopic, Guide> = {
  inspect: {
    title: 'Find workloads and checks without running project code',
    usage: 'inspect [--cwd PATH]',
    impact: 'read',
  },
  init: {
    title: 'Save a reusable workload in a new fast.toml',
    usage: 'init [--script NAME | -- COMMAND ...]',
    options: source,
    impact: 'stage',
    examples: ['init --script bench --workspace @store/report', 'init -- python main.py'],
  },
  scan: {
    title: 'Measure a command and find where the time goes',
    usage: 'scan [--script NAME | --workload NAME | -- COMMAND ...]',
    options: [...source, 'quick'],
    impact: 'run',
    examples: [
      'scan --quick -- node bench.mjs',
      'scan --script bench',
      'scan --whole -- go run ./cmd/report',
    ],
  },
  context: {
    title: 'Explain a saved hotspot, its callers, dependencies and checks',
    usage: 'context [--session ID] [--focus FILE::FUNCTION | --attempt ID]',
    options: [...review, 'focus'],
    impact: 'read',
    examples: ['context', 'context --focus src/index.ts::rank --compact'],
  },
  plan: {
    title: 'Compare strategies for a measured function',
    usage: 'plan [--session ID] [--native | --port | --target NAME]',
    impact: 'read',
    options: ['session', ...choice, 'agent'],
    examples: ['plan --native', 'plan --port --focus src/index.ts::rank'],
  },
  go: {
    title: 'Try optimizations and check the result in a project copy',
    usage: 'go [--session ID | --script NAME | -- COMMAND ...]',
    impact: 'run',
    options: ['session', ...choice, ...source, ...timing, 'limit', 'agent', 'rounds'],
    examples: [
      'go --native --script bench',
      'go --native -- python app.py',
      'go --session ID --auto',
      'go --bundle --script bench',
    ],
  },
  prepare: {
    title: 'Create an editable copy and a task brief',
    usage: 'prepare [--session ID] [--focus FILE::FUNCTION]',
    options: ['session', ...choice],
    impact: 'stage',
    examples: ['prepare --native', 'prepare --target zig'],
  },
  verify: {
    title: 'Test the edited copy and measure it against the original',
    usage: 'verify [--session ID] [--attempt ID]',
    options: [...review, ...timing, 'build'],
    impact: 'run',
    examples: ['verify --attempt a1 --runs 9'],
  },
  status: {
    title: 'See the latest measurement, result and next step',
    usage: 'status [--session ID]',
    options: ['session'],
    impact: 'read',
  },
  history: { title: 'List previous sessions for this project', usage: 'history', impact: 'read' },
  diff: {
    title: 'Review a saved patch or inspect a trial in progress',
    usage: 'diff [--session ID] [--attempt ID]',
    options: review,
    impact: 'read',
  },
  report: {
    title: 'Generate an offline HTML and Markdown comparison',
    usage: 'report [--session ID]',
    options: ['session'],
    impact: 'stage',
  },
  apply: {
    title: 'Apply a verified winner after reviewing its diff',
    usage: 'apply [--session ID] [--attempt ID]',
    options: review,
    impact: 'apply',
  },
  undo: {
    title: 'Restore files changed by a previous application',
    usage: 'undo [--session ID]',
    options: ['session'],
    impact: 'undo',
  },
  doctor: { title: 'Check local runtimes, compilers and worker versions', usage: 'doctor', impact: 'run' },
  languages: { title: 'Show available language support and compilers', usage: 'languages', impact: 'run' },
  mcp: {
    title: 'Start an MCP server over standard input and output',
    usage: 'mcp [--cwd PATH] [--config json|toml]',
    options: ['config'],
    impact: 'run',
    examples: [
      'mcp --cwd ./project',
      'mcp --config json --cwd ./project',
      'mcp --config toml --cwd ./project',
    ],
  },
};
const descriptions: Record<string, string> = {
  'script NAME': 'Run a package.json script, for example bench',
  'workspace NAME': 'Select a package by name or folder',
  'no-infer': 'Skip automatic build, type-check, test and loader detection',
  'workload NAME': 'Choose a command saved in fast.toml',
  'test JSON': 'Override project tests with a JSON array of arguments',
  quick: 'Map sampled files and skip argument counts for a faster JS, TS or Python scan',
  whole: 'Compare the entire command without replaying individual calls',
  'profile-command JSON': 'Supply an external profiler as a JSON argument array',
  auto: 'Consider same-language changes and suitable ports',
  native: 'Keep the current project language',
  port: 'Rank other languages for the measured function',
  'target NAME': 'Limit porting to one language',
  'focus FILE::FN': 'Choose a function or a file for a whole-command trial',
  'also FILE::FN': 'Include another measured function, up to 7 times',
  bundle: 'Test up to 3 local edits together on measured functions',
  'strategy NAME': 'Choose one strategy ID from plan',
  'agent PROGRAM': 'Ask a local editor to rank or edit a trial',
  'rounds N': 'Allow 1–4 editing rounds per strategy',
  'limit N': 'Try at most N strategies, default 3',
  alloc: 'Sample allocations where supported',
  'runs N': 'Use exactly N timed runs per side, 3–100. Default 7, extended once to 21 when close',
  'gain PERCENT': 'Require at least this much gain, e.g. 5',
  'build JSON': 'Build a port with a JSON array of arguments',
  'session ID': 'Resume a saved measurement',
  'attempt ID': 'Choose a particular trial',
  'config FORMAT': 'Print client configuration with local paths, json or toml',
  'cwd PATH': 'Use this project folder',
  details: 'Show extra measurements and diagnostics',
  json: 'Print one machine-readable object without progress',
  compact: 'Print a smaller JSON response for agents',
};
const shared = ['cwd', 'details', 'json', 'compact'];
export function helpData(topic?: string) {
  const name = topic as HelpTopic;
  if (!topic)
    return {
      schema: 1,
      version,
      commands: [...commands, 'mcp'],
      topics,
      flags: descriptions,
      exitCodes: {
        0: 'success',
        1: 'input or runtime error',
        3: 'no verified winner or more evidence needed',
      },
    };
  if (!Object.hasOwn(topics, name))
    throw new Error('Unknown command ' + topic + '. Run fast-anything --help.');
  const spec = topics[name];
  const options = Object.fromEntries(
    Object.entries(descriptions).filter(([id]) =>
      [...(spec.options ?? []), ...shared].includes(id.split(' ')[0]!),
    ),
  );
  return { schema: 1, version, command: name, ...spec, flags: options };
}
export function helpText(topic?: string) {
  const info = helpData(topic);
  if (!('usage' in info))
    return (
      [
        '  Find what is slow, test a fix and review the patch.',
        '',
        '  Start here',
        '    fast-anything                       Open the guided menu',
        '    fast-anything inspect               Find available workloads',
        '    fast-anything go --native --script bench',
        '    fast-anything scan -- python app.py',
        '',
        '  Measure     inspect  init  scan  context  plan',
        '  Optimize    go  prepare  verify',
        '  Review      status  history  report  diff  apply  undo',
        '  Setup       doctor  languages  mcp',
        '',
        '  Keep your language with --native. Explore alternatives with --port.',
        '  Use trusted projects. Run diff before applying a change.',
        '',
        '  More help   fast-anything go --help',
        '  Agents      --json, --compact or fast-anything mcp',
      ].join('\n') + '\n'
    );
  return (
    [
      '  ' + info.title,
      '',
      '  fast-anything ' + info.usage,
      ...(info.examples?.length
        ? ['', '  Examples', ...info.examples.map((s) => '    fast-anything ' + s)]
        : []),
      '',
      '  Options',
      ...Object.entries(info.flags).map(([k, v]) => '    --' + k.padEnd(24) + v),
      ...(info.impact === 'run' ? ['', '  Project commands can execute code. Use trusted projects.'] : []),
    ].join('\n') + '\n'
  );
}
