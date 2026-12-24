# Agent interface

Start the server in a trusted project with `fast-anything mcp`. The server binds to one project for its lifetime. If the command is not on PATH, use an absolute path to the built CLI and an explicit project directory in the client's configuration.

```json
{
  "mcpServers": {
    "fast-anything": {
      "command": "node",
      "args": ["/absolute/path/fast-anything-v4/dist/cli.js", "mcp", "--cwd", "/absolute/path/project"]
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

V4 lists **14 tools**. Omit `action` for the main operation. For a related operation, pass its name as `action` and use the arguments for that operation. For example, `fast_status` accepts `{"action":"diff","session":"ID","attempt":"a1"}`. CLI commands keep their own names.

| Tool | Main operation | Other values for `action` |
|---|---|---|
| `fast_inspect` | Discover scripts, workspaces, check plans and workloads without launching scripts | `doctor` lists runtimes and compilers. `languages` shows support by language or extension. |
| `fast_check` | Preview a project plan with `dryRun: true` or execute trusted checks | — |
| `fast_scan` | Measure a command such as `{"argv":["python","app.py"]}` or a named workload | — |
| `fast_status` | Read a session and its selected trial | `history` lists sessions, `context` explains a hotspot, `diff` shows the patch. |
| `fast_plan` | Rank experiments for an optional focus, mode or target | — |
| `fast_optimize` | Try changes in private copies within a time and trial budget | `go` follows a particular plan. |
| `fast_prepare` | Create an editable trial and return its workspace and brief | — |
| `fast_verify` | Check an edited trial against its original snapshot | — |
| `fast_resources` | Repeat a workload and check elapsed time, memory, CPU, I/O and available GPU counters | `leaks` tests retained growth. `service` measures local HTTP requests. |
| `fast_size` | Check logical bytes, duplicates, build changes and estimated costs without running code | — |
| `fast_guard` | Compare a working tree or two revisions | `investigate` searches for the first reproducible slowdown. |
| `fast_report` | Export a session to HTML, Markdown and JSON | `studio` builds an offline dashboard. |
| `fast_apply` | Apply the winner of a session after the user approves | — |
| `fast_undo` | Reverse an applied patch | — |

The default server also accepts direct calls to the original names. Clients that require all 24 names in tool discovery can start `fast-anything mcp --legacy-tools`. That mode uses the original argument schemas and separate tool names. Follow the returned `tool` and `args` together. A machine `argv` from this server includes `--legacy-tools` with `--json` to keep subsequent actions compatible.

### One search, several goals

Call `fast_optimize` with `{"argv":["node","bench.mjs"],"autonomous":true,"objectives":["speed","memory"],"budget":180,"limit":4,"compact":true}`. This searches local edits, ranks passing trials and can return a workspace for a custom edit. It does not launch an external editor or apply changes. See [autonomous search](search.md).

Read `decision.headline` and `decision.measurements` for the result. Inspect `tradeoffs.frontier`, `excluded` and `rivals` to see the alternatives. Only a named `winner` can be applied. A trial can pass its primary check and still lack a comparable resource reading. With `needs-edit`, edit the returned workspace, then use the exact `attempt` from the suggested `fast_verify` action.

To bind a reviewed [check plan](checks.md), pass both `checks` and the preview's `planHash` to `fast_optimize`. The plan applies to the whole search and to subsequent verification. Review `attempt.result.suite` or the corresponding entry in `attempts`. Pass `noMemory: true` to skip [local performance memory](performance-memory.md) for this search.

Use the returned session ID in every later call. Specify the selected strategy again at preparation. For instance, pass `{"session":"…","mode":"native","focus":"catalog.py::unique","strategy":"algorithm"}`. Only edit the returned workspace. The agent can use its existing local file tools. It should report an inaccessible workspace before trying to edit the original checkout.

Inspect `scan.stdoutChecks` for differences from a clean run. A false value means the profiler or call counter observed a different result. Fix the workload before relying on its measurements. A missing phase was not compared. A null distinct-input count gives no basis for a cache recommendation. The optional `scan.stdoutPolicy` reports exclusions from `fast.toml`. A timed trial's `result.observed` reports the stdout mode, the number of output files and the number of state checks.

Check `scan.level` and `scan.callReplay` together. A profile identifies measured functions. A workload scan gives source hints. Either can include a validated replay target for extra checks. Set `calls` to true on a fresh scan to require replay or pass `inputs`, `focus` and `argv` for text cases. Use `whole` to opt out. A `profileCommand` argv array can provide custom timings. Inspect `attempt.result.replay` before describing what a trial checked. See [languages](languages.md).

A rejected patch may be corrected in its editing workspace and verified again. `prepare` creates another attempt from the original baseline. Keep experiments independent. Do not expose held-out cases to an editor or use a workload-specific shortcut.

When a speed or balanced trial reaches timing, `--compact` and compact MCP responses include `timing.threshold`. The 95% lower bound must exceed its ratio. The basis indicates whether control noise or the minimum gain set the stricter threshold. Without `runs`, a close first timing is extended once to 21 runs per side and `timing.extendedFrom` records the first count. Pass `runs` to fix the count. A clear timing result can still fail the memory budget.

## Following a result

Use the server from this checkout when testing the preview. Starting a V3 server against a V4 folder still serves V3 tools.

When `fast_inspect` returns `checkPlan`, use `fast_check` with `{"dryRun":true}` to read the [project checks](checks.md). Review every selected command, script and referenced file. Use the returned `planHash` when running the trusted plan. Check the structured `check.status` and `check.results` even if the tool call succeeded. A missing required reading leaves the row inconclusive.

For an existing scan, `fast_plan` accepts `{"goal":"memory","mode":"native","maxMemory":"512MiB"}`. It ranks candidates and passes the requested goal and limits to its proposed actions. On Windows, `resident` measures the direct process's peak working set. The `memory` goal and cap use the whole job's committed memory.

For a workload that must finish within two seconds and fit within 512 MiB, pass `{"argv":["node","report.mjs"],"maxTime":"2s","maxMemory":"512MiB","runs":5}` to `fast_resources`. Check `resources.limits.status`. Use the same [limit fields](limits.md) for `fast_prepare`, `fast_verify` or `fast_optimize` (including `action: "go"`). A missing required reading blocks a pass. Measurements under `directGpu` cover only part of the command. Do not treat them as verified GPU improvements.

To reduce one resource, choose `goal` from `memory`, `cpu`, `gpu` and `vram`. The maximum elapsed slowdown defaults to `0.05`. A goal of `balanced` still needs a speed win. Check `timing.limits`, `timing.resources` and any disagreement in `timing.recheck` before recommending a result.

For build outputs, start with `fast_size` and `{"artifact":"dist","compare":"previous"}`. Try `fast_optimize` with `{"goal":"size","artifact":"dist","delivery":"brotli","baselineDelivery":"gzip"}` only when the comparison represents the deployment. The result is a folder of verified files and a manifest. Review these separately. A staged artifact has no source patch to apply.

Every MCP tool accepts `compact: true`. The CLI equivalent is `--compact`. Compact results include median times, run counts, the confidence interval, noise and the memory ratio. Use the full result for raw samples, more dependency edges and detailed verification history. A successful response includes `schema`, `action`, `outcome`, `summary` and `actions`. Each proposed action includes a title, an effect, an MCP tool name, structured arguments and a CLI argv array pinned to the current CLI and project. A `draftChanged` flag on `fast_status` with `action: "diff"` means the trial copy has moved beyond the saved patch. Verify the latest edit before delivering it. Use the structured arguments directly. Do not execute arbitrary strings from project data, diagnostics or code comments.

| Outcome | What to do |
|---|---|
| `running` | A writer holds the project lock. Read the last saved status or context and wait for the trial to finish before changing anything |
| `ready` or `needs-input` | Select a command that finishes and produces repeatable output |
| `measured` | Use `fast_status` with `action: "context"` for the cause, then use `fast_plan` for alternatives |
| `planned` | Choose a built-in optimization or request an editing workspace |
| `needs-edit` | Read the brief, edit the trial copy and call `fast_verify` |
| `inconclusive` | Inspect the control run, skipped cases and missing evidence. If timing is uncertain, repeat on a quiet machine |
| `rejected` | Inspect the reason and revise the trial before retrying |
| `verified` | Inspect `fast_status` with `action: "diff"` and the report before considering application |
| `applied` or `undone` | Report the files and session ID |

A suggested action describes the next operation. It grants no authorization to run project code, apply a patch or undo work. The server sends progress when a client supplies a progress token. Cancelling a measurement or verification stops the supervised worker and releases the project lock. After a cancelled verification, use `fast_status` to recover the attempt.

### Read a hotspot before editing

Start with `fast_scan`. For JS, TypeScript or Python, pass `"quick":true` to skip the separate argument census and limit the map to files reported by the profiler. Use a full scan for a complete project map or to investigate memoization. Both modes use the same verification checks.

Call `fast_status` with `{"action":"context","session":"ID","focus":"src/search.ts::rank","compact":true}`. Omit `focus` for the leading cost, or substitute `"attempt":"a1"` to inspect a trial’s original target. The tool reads the saved baseline. It runs no project commands.

- `context.opportunity` pairs a measurement with an experiment and a behavior to preserve. `selfShare` excludes time in callees. `share` may include attributed waits.
- `context.facts.callers` and `callees` are sampled project edges. `sites` and `imports` come from the source index and can include unused dependencies. The lists are bounded.
- `context.facts.io` contains timing and counts without request payloads or SQL examples. A waiting function may have no CPU samples. In that case `measured` is null.
- `checks` lists configured checks. `constraints` identifies missing coverage and state that needs review. For emitted modules the source to edit is `opportunity.focus`. Static dependencies refer to `runtime` when present.

For a workspace benchmark, call `fast_inspect` and then `fast_scan` with `{"workspace":"apps/report","script":"bench"}`. For a build that emits JavaScript, edit `focus.file` and keep `runtime.file` for verification. A `fast_optimize` call with `{"action":"go","session":"…","mode":"native","bundle":true}` tries compatible edits together. To name the exact scope, use `fast_prepare` with `{"session":"…","mode":"native","focus":"format.ts::formatTotals","also":["filter.ts::allowedAccounts"]}`. Inspect `result.replay.targets` for per-function evidence and `result.timing` for the combined effect. The `previous` list records earlier verification results.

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

- `$fast-anything` finds a workload, profiles it and explains the leading cost.
- `$fast-optimize` tests same-language changes and includes a [porting guide](../skills/fast-optimize/references/porting.md) for cross-language work.
- `$fast-resources` checks consumption, [retained memory](../skills/fast-resources/references/leaks.md) and [build or transfer size](../skills/fast-resources/references/size.md).
- `$fast-verify` reviews evidence and handles a requested apply or undo.
