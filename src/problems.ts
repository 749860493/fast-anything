import { errorText } from './system.js';
import { commands } from './meta.js';

// `command` is the command the user ran, so the hint can point at its own help.
export function problem(error: unknown, command?: string) {
  const e = error as { issues?: { path: PropertyKey[]; message: string }[] };
  const message = e?.issues?.length
    ? e.issues.map((i) => (i.path.length ? '--' + i.path.join('.') + '  ' : '') + i.message).join('\n')
    : errorText(error);
  const rules: [RegExp, string, string | undefined][] = [
    [
      /print a deterministic result|declare output files or state/i,
      'missing_output',
      'Print a stable value such as a file digest, or configure output files or state in fast.toml.',
    ],
    [
      /^Check plan changed after review/i,
      'check_plan_changed',
      'Review the revised plan with fast-anything check --dry-run before using its new hash.',
    ],
    [
      /^(?:Check plan not found|Invalid check |Duplicate check ID|Unknown check ID|Use a regular check plan)/i,
      'check_plan_invalid',
      'Validate fast-checks.json with fast-anything check --dry-run. Add --checks PATH for a different file.',
    ],
    [
      /cancell?ed|operation was aborted/i,
      'cancelled',
      'Run fast-anything status to see any saved progress.',
    ],
    [
      /No session|session belongs|session.json/i,
      'session_missing',
      'Use fast-anything history in the same project folder or start with fast-anything scan.',
    ],
    [
      /No (?:matching attempt|trial)|nothing applied/i,
      'trial_missing',
      'Use fast-anything status to check the session and trial IDs.',
    ],
    [
      /No unique benchmark|--script|workspace package|No script|workload.*required|unknown workload|no workload/i,
      'workload_required',
      'Run fast-anything inspect or pass a command, e.g. fast-anything scan -- node bench.mjs.',
    ],
    [
      /excluded by \.gitignore|excluded from isolated snapshots/i,
      'excluded_artifact',
      'Configure [checks].build in fast.toml or invoke the build launcher (e.g. cargo run --release --bin <name> -- <args>).',
    ],
    [
      /Cannot find (?:package|module)|ERR_MODULE_NOT_FOUND|Cannot resolve|ModuleNotFoundError/i,
      'dependency_missing',
      'Check installed dependencies and the selected workspace. Run the command once in the project.',
    ],
    [
      /changed since scan|snapshot changed|local changes|modified since/i,
      'snapshot_changed',
      'Your files have been preserved. Start a new scan with the current source.',
    ],
    [
      /No replayable|No source files|measured path|unprotected source/i,
      'focus_missing',
      'Use a representative command and a named function, or use --whole with deterministic output.',
    ],
    [
      /compiler|missing native worker|not found on PATH/i,
      'tool_missing',
      'Run fast-anything doctor to check local tools.',
    ],
    [/another.*running|busy|locked/i, 'busy', 'Wait for the running command to finish before retrying.'],
    [
      /unknown command|--|input|unknown option/i,
      'invalid_input',
      command && ([...commands, 'pr', 'demo', 'mcp'] as string[]).includes(command)
        ? 'Use fast-anything ' + command + ' --help for examples.'
        : 'Use fast-anything --help for the list of commands.',
    ],
  ];
  const match = rules.find(([re]) => re.test(message));
  return { schema: 1, code: match?.[1] ?? 'operation_failed', error: message, hint: match?.[2] };
}
