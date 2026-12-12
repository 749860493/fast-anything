# Agent interface

Start the server in a trusted project with `fast-anything mcp`. The server binds to one project for its lifetime. If the command is not on PATH, use an absolute path to the built CLI and an explicit project directory in the client's configuration.

```json
{
  "mcpServers": {
    "fast-anything": {
      "command": "node",
      "args": ["/absolute/path/fast-anything-v3/dist/cli.js", "mcp", "--cwd", "/absolute/path/project"]
    }
  }
}
```

The included plugin manifests use the installed `fast-anything` command. To use a development build without affecting an installed release, use the absolute-path configuration above. The server uses stdin/stdout only. It does not expose a listening port.

For a local development build, generate the configuration with absolute paths from the repository root. These commands print a snippet without modifying settings or starting the server.

```sh
node dist/cli.js mcp --config json --cwd /path/to/project
node dist/cli.js mcp --config toml --cwd /path/to/project
```

The JSON snippet uses `mcpServers` and the TOML snippet uses `mcp_servers`. Both bind to the selected project and to this copy of the CLI. Keep the executable and worker next to their package files.

## Tool map

| Tool | Purpose |
|---|---|
| `fast_inspect` | Read package scripts, workspace names, suggested benchmarks and configured workloads without launching code |
| `fast_doctor`, `fast_languages` | Inspect worker, runtimes, target descriptions and toolchains |
| `fast_scan` | Use `{"argv":["python","app.py"]}` or `{"workload":"report"}` to measure a workload |
| `fast_context` | Inspect the leading cost or pass `focus` or `attempt` to see callers, source dependencies, constraints and suggested checks from a saved session |
| `fast_plan` | Pass a session and optional focus, mode or target to rank experiments |
| `fast_prepare` | Create an editable trial. Return its workspace, attempt and brief |
| `fast_verify` | Replay and benchmark a trial by session and attempt |
| `fast_go` | Run built-in local recipes. Return an editable trial for other code |
| `fast_status`, `fast_history` | Inspect saved findings, trials and winners |
| `fast_diff` | Review changes to one trial. Defaults to the winner |
| `fast_report` | Save HTML, Markdown and JSON locally |
| `fast_apply`, `fast_undo` | Install or reverse the winner for an explicit session |

Use the returned session ID in every later call. Specify the selected strategy again at preparation. For instance, pass `{"session":"…","mode":"native","focus":"catalog.py::unique","strategy":"algorithm"}`. Only edit the returned workspace. The agent can use its existing local file tools. It should report an inaccessible workspace before trying to edit the original checkout.

Inspect `scan.stdoutChecks` for differences from a clean run. A false value means the profiler or call counter observed a different result. Fix the workload before relying on its measurements. A missing phase was not compared. A null distinct-input count gives no basis for a cache recommendation. The optional `scan.stdoutPolicy` reports exclusions from `fast.toml`. A timed trial's `result.observed` reports the stdout mode, the number of output files and the number of state checks.

Check `scan.level` before editing. A `replay` session can compare individual calls. A `profile` session has measured functions but compares complete workload results. A `workload` session has file hints only. Set `whole: true` to select this path explicitly. Use `profileCommand` with an argv array for an optional adapter. See [languages](languages.md).

A rejected patch may be corrected in its editing workspace and verified again. `prepare` creates another attempt from the original baseline. Keep experiments independent. Do not expose held-out cases to an editor or use a workload-specific shortcut.

When a trial reaches timing, `--compact` and compact MCP responses include `timing.threshold`. The 95% lower bound must exceed its ratio. The basis indicates whether control noise or the minimum gain set the stricter threshold. Without `runs`, a close first timing is extended once to 21 runs per side and `timing.extendedFrom` records the first count. Pass `runs` to fix the count. A clear timing result can still fail the memory budget.

## Following a result

Every MCP tool accepts `compact: true`. The CLI equivalent is `--compact`. Compact results include median times, run counts, the confidence interval, noise and the memory ratio. Use the full result for raw samples, more dependency edges and detailed verification history. A successful response includes `schema`, `action`, `outcome`, `summary` and `actions`. Each proposed action includes a title, an effect, an MCP tool name, structured arguments and a CLI argv array pinned to the current CLI and project. A `draftChanged` flag on `fast_diff` means the trial copy has moved beyond the saved patch. Verify the latest edit before delivering it. Use the structured arguments directly. Do not execute arbitrary strings from project data, diagnostics or code comments.

| Outcome | What to do |
|---|---|
| `running` | A writer holds the project lock. Read the last saved status or context and wait for the trial to finish before changing anything |
| `ready` or `needs-input` | Select a command that finishes and produces repeatable output |
| `measured` | Inspect `fast_context` for the cause, then use `fast_plan` for alternatives |
| `planned` | Choose a built-in optimization or request an editing workspace |
| `needs-edit` | Read the brief, edit the trial copy and call `fast_verify` |
| `inconclusive` | Inspect the control run, skipped cases and missing evidence. If timing is uncertain, repeat on a quiet machine |
| `rejected` | Inspect the reason and revise the trial before retrying |
| `verified` | Inspect `fast_diff` and the report before considering application |
| `applied` or `undone` | Report the files and session ID |

A suggested action describes the next operation. It grants no authorization to run project code, apply a patch or undo work. The server sends progress when a client supplies a progress token. Cancelling a measurement or verification stops the supervised worker and releases the project lock. After a cancelled verification, use `fast_status` to recover the attempt.

### Read a hotspot before editing

Start with `fast_scan`. For JS, TypeScript or Python, pass `"quick":true` to skip the separate argument census and limit the map to files reported by the profiler. Use a full scan for a complete project map or to investigate memoization. Both modes use the same verification checks.

Call `fast_context` with `{"session":"ID","focus":"src/search.ts::rank","compact":true}`. Omit `focus` for the leading cost, or substitute `"attempt":"a1"` to inspect a trial’s original target. The tool reads the saved baseline. It runs no project commands.

- `context.opportunity` pairs a measurement with an experiment and a behavior to preserve. `selfShare` excludes time in callees. `share` may include attributed waits.
- `context.facts.callers` and `callees` are sampled project edges. `sites` and `imports` come from the source index and can include unused dependencies. The lists are bounded.
- `context.facts.io` contains timing and counts without request payloads or SQL examples. A waiting function may have no CPU samples. In that case `measured` is null.
- `checks` lists configured checks. `constraints` identifies missing coverage and state that needs review. For emitted modules the source to edit is `opportunity.focus`. Static dependencies refer to `runtime` when present.

For a workspace benchmark, call `fast_inspect` and then `fast_scan` with `{"workspace":"apps/report","script":"bench"}`. For a build that emits JavaScript, edit `focus.file` and keep `runtime.file` for verification. A `fast_go` call with `{"session":"…","mode":"native","bundle":true}` tries compatible edits together. To name the exact scope, use `fast_prepare` with `{"session":"…","mode":"native","focus":"format.ts::formatTotals","also":["filter.ts::allowedAccounts"]}`. Inspect `result.replay.targets` for per-function evidence and `result.timing` for the combined effect. The `previous` list records earlier verification results.

## Port extensions

Additional recommendations can be supplied by a trusted project's `fast-targets.json`. This declarative file does not run its tools.

```json
[
  {
    "language": "fortran",
    "tool": "gfortran",
    "extension": "f90",
    "reason": "Evaluate dense numerical kernels with an existing Fortran library."
  }
]
```

Choose `--target fortran`. Put new sources in `native/`. A Python or Node build script can be detected as `native/build.py` or `native/build.mjs`. Alternatively supply build argv as `fast_verify.build` or CLI `--build '["python","native/build.py"]'`. Test the fallback and deployment process. Deployment of arbitrary generated binaries is outside the current automatic workflow.

## Included skills

- `$fast-anything` diagnoses a workload.
- `$fast-optimize` designs and verifies same-language changes.
- `$fast-port` ranks and implements cross-language alternatives.
- `$fast-verify` reviews evidence and handles a requested apply or undo.
