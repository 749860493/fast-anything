# Command-line guide

**Measure the bottleneck. Compare fixes. Review the winning patch.**

Fast Anything measures executable workloads with repeatable output. The CLI, console and MCP server share one session format. Use the [V4 guide](v4.md) and the [language matrix](languages.md) to choose between integrated replay, function probes, custom drivers, stdin cases and whole-program checks.

![Two Vue optimizations compared in Windows Terminal](fast-anything-cli.png)

## Install a published version

For V4 alpha use the source build below. The unqualified npm command installs the public release.

```sh
npm i -g @el4cteo/fast-anything
fast-anything doctor
```

The CLI needs Node 24.14 or newer and Git. npm adds the worker for your system from a separate package: Windows x64, Linux x64 or arm64 with glibc, macOS arm64 or x64. If you install with `--omit=optional` the worker is missing and the CLI tells you which package to add. On other systems, build from source.

## Run from source

A source build uses Node 24.14 or newer, npm, Git, Rust stable 1.100 or newer and a native linker. Releases are tested on Node 26. Install Python for Python workloads and the example suite. Node runs the included TypeScript files directly. The worker is built once on your machine. An application can stay entirely in its original language.

```sh
npm ci
npm run build
node dist/cli.js doctor
node dist/cli.js --cwd examples/ts-invoices
```

Running without a command in an interactive terminal opens the keyboard console. See [the terminal guide](fast-anything-help.png). On Windows the repository also includes `fast-anything.cmd`. Substitute `node /path/to/dist/cli.js` for `fast-anything` when working from an unpacked source tree.

### Terminal logo

In Windows Terminal the CLI displays the project's original artwork with SIXEL. On terminals without inline graphics the CLI uses an icon derived from the same vector. Use `FAST_ANYTHING_LOGO=blocks` for the text-cell icon, `FAST_ANYTHING_LOGO=plain` for a text heading or `FAST_ANYTHING_LOGO=sixel` in another compatible terminal. `NO_COLOR`, redirected output and machine responses skip graphics. Run `npm run brand` after updating the source vectors in `docs/assets`.

## V4 commands

Open the menu with `fast-anything` on an interactive terminal. Use `/` to search every tool, arrow keys or a number to select, Enter to continue and Esc to go back. From **More tools**, open the offline studies or set resource limits. A result can have multiple next steps. Actions that run project code ask for confirmation. Applying or undoing a patch always has its own confirmation in the menu.

| Command | Purpose |
|---|---|
| `check --dry-run` | Preview [project checks](checks.md). Use `check --only ID` to run one trusted entry. |
| `plan --native --goal memory` | Use a saved scan to find edits that avoid temporary buffers. The preview leaves the session unchanged. |
| `optimize --autonomous --objectives speed,memory --script bench` | [Compare speed and memory](search.md) within one search. A verified patch still needs review. |
| `optimize --checks fast-checks.json --plan-hash HASH --script bench` | Require the full [reviewed plan](checks.md) before a trial can win |
| `optimize --native --budget 3m --limit 4 --goal balanced` | Try edits in copies. Add `--deep` for a broader search. See [goal selection](v4.md). |
| `resources --max-memory 512MiB --max-time 1.5s --script bench` | Measure whole runs against [resource limits](limits.md) |
| `optimize --goal cpu --max-slowdown 3 -- node bench.mjs` | Look for less CPU time, allowing up to 3% slower elapsed time |
| `leaks --focus app.mjs::read --inputs cases.json` | Check retained growth after repeated Node or Python calls |
| `leaks --scenario fast-service.json --resident` | Check memory trends in a directly launched service |
| `size --artifact dist --compare previous --max-bytes 50000000` | Compare build sizes and fail above the byte ceiling |
| `optimize --goal size --artifact dist --delivery brotli --baseline-delivery gzip` | Verify [smaller transfers](size.md) against on-demand gzip |
| `scan --calls --focus file::function` | Require a replay target on a new session |
| `scan --inputs cases.json --focus file -- command` | Run an executable once per supplied stdin case |
| `service --scenario fast-service.json` | Start a local server, check responses and measure latency and throughput |
| `guard --base HEAD -- node bench.mjs` | Compare the working tree against a revision |
| `investigate --since v1 --head HEAD -- node bench.mjs` | Search the first-parent history for a regression |
| `pr --base main --head HEAD --dry-run` | Preview a [pull request review](pull-requests.md) without running either revision |
| `pr --base main --head HEAD --patch review.patch` | Compare committed revisions and save a verified suggestion for human review |
| `studio` | Rebuild the local offline dashboard for the selected project |

## First run in a TypeScript project

Open the menu with `fast-anything` or run the commands below. Pick a representative command that finishes, such as a report, a batch job or a benchmark with repeatable output. Use a trusted project with disposable data. Workloads, checks and editors execute local code.

```sh
fast-anything inspect
fast-anything scan --script bench --workspace apps/report
fast-anything plan --native
fast-anything go --native --session ID
fast-anything diff --session ID
```

Replace `ID` with the session printed by `scan`. You can also follow the suggested command on each result. A verified patch stays in the session until you choose `apply`. If a change needs manual work, `prepare` gives you a private checkout and a task brief. Use `verify` after editing it. See [TypeScript projects](typescript.md) for builds, package managers, source maps and multi-file edits.

## Understand a slow command

```sh
fast-anything scan --quick -- node --import tsx src/report.ts
fast-anything context --details
fast-anything context --focus src/report.ts::loadCustomers
```

For JavaScript, TypeScript and Python, `scan --quick` runs a baseline and a sampled profile. It indexes files reported by the profiler. A full `scan` also maps the rest of the project and counts calls and distinct argument sets when possible. Use one before deciding to cache a result or move work across languages. Both modes keep the same checks for a trial.

Open **Explore the bottleneck** in the menu or use `context` on a saved session. Sampled calls show where time flowed during that run. Source dependencies show what the function can call, including calls inside loops. If the program spends most of its time waiting, the first suggestion may be to batch requests even when the caller uses little CPU.

[See the context view in Windows Terminal](fast-anything-context.png). Use `context --attempt a1` for a trial’s original target. Add `--details` for file imports and other candidates. During longer operations the terminal displays the current phase, elapsed time and measured progress when a count is available. `status` compares timings and confidence intervals across trials.

## Try it locally

```sh
node dist/cli.js go --bundle --cwd examples/ts-invoices
node dist/cli.js status --details --cwd examples/ts-invoices
node dist/cli.js go --native --cwd examples/python
node dist/cli.js diff --cwd examples/python
node dist/cli.js report --cwd examples/python
node dist/cli.js go --auto --cwd examples/kernel
node dist/cli.js go --native --cwd examples/typescript
```

The invoice example tests a currency formatter and account filtering together. Other examples exercise ordered deduplication and an integer reduction. Built-in deterministic edits recognize narrow source patterns. Other code gets an isolated workspace with an implementation brief. Use the MCP workflow, your own edits or an explicitly selected editor to implement it. A prepared trial is still unverified.

## Use your own project

Run from the project root. Supply the program and arguments after `--`. Use a representative workload that terminates, with deterministic results and disposable data.

```sh
fast-anything scan -- python app.py
fast-anything plan --auto
fast-anything prepare --native --focus src/catalog.py::unique
fast-anything verify --attempt a1 --runs 7
fast-anything diff
fast-anything apply
fast-anything undo
```

Edit the workspace printed by `prepare` before verifying it. Use `apply` to install a verified change. `undo` checks the installed bytes before reversal. Use `--session ID` to select a previous project snapshot. `history` lists IDs. `status` shows all trials and the current winner. A new `go` comparison selects from its own trials.

If a process stops partway through `apply` or `undo`, run `fast-anything status --session ID` to identify the interrupted attempt. Review your edits, then run `fast-anything undo --session ID`. Files that already match the original stay in place. V4 stops if it finds bytes that match neither version. Save any later edits separately before resolving that conflict.

| Option | Selection |
|---|---|
| `--auto` | Compare eligible approaches on the same baseline |
| `--native` | Keep the original application language |
| `--port` | Rank alternative languages and explain the trade-offs |
| `--target cpp` | Restrict the comparison to a target, such as C++, Rust, Zig or Go |
| `scan --quick` | Map sampled files and omit the extra argument counting run |
| `--whole` | Measure an arbitrary executable without requiring a function profiler |
| `--profile-command JSON` | Supply separate profiler argv, including a custom adapter |
| `--agent PROGRAM` | Run an explicitly selected local editor in each checkout with a brief on stdin |
| `--rounds N` | Give that editor up to four rounds of feedback |
| `--limit N` | Cap the number of strategies tried by `go` |
| `--script NAME` / `--workspace NAME` | Choose a project script by package name or folder |
| `--no-infer` | Skip inferred Node checks and runtime loaders |
| `--bundle` | Try up to three measured JS or TS functions together |
| `--also FILE::FN` | Include another measured function with `--focus` for replay |
| `--details` | Include checks, profiling notes and uncertainty in terminal output |
| `--json` / `--compact` | Emit a full or shorter response with typed CLI and MCP actions |

For a model recommendation before editing, run `fast-anything plan --port --agent codex` after profiling. The adviser reads a private checkout and returns one eligible strategy plus its reasoning. Invalid choices fall back to the local ranking. When multiple options exist, `go` with Codex or Claude also requests a recommendation. A forced target takes precedence. Using a provider may send project context to that provider and use its quota.

For an editor-driven comparison, for example, use `fast-anything go --auto --agent codex --rounds 2 -- node app.js`. The editor must be installed and authenticated. A custom executable reads stdin and leaves edits in the current folder. MCP never calls a second editor. Neither interface automatically applies the result.

## Repeatable workloads

Create a starting file with `fast-anything init -- node main.ts`. An existing file is preserved. Choose a named workload with `--workload report`.

```toml
[[workload]]
name = "report"
run = ["python", "-m", "shop", "report"]
warmup = 1
timeout = "60s"

[checks]
test = ["python", "-m", "unittest", "-q"]

[proof]
runs = 7
max_runs = 21
min_gain = "3%"
max_memory_growth = "15%"
fuzz = 32
planted_bugs = 3
```

If the command prints a timer alongside the result, add a narrow filter inside the relevant `[[workload]]` block.

```toml
ignore_lines = ['^elapsed=[0-9]+ ms$']
```

This example skips a line like `elapsed=284 ms`. All remaining bytes must match, including line endings. File and state checks remain active. A whole-command trial needs some output after filtering, declared output files or a state check. Avoid patterns that could hide a wrong answer.

A replay scan compares stdout with the clean run. If it changes under the profiler or while counting arguments, the CLI warns you and discards the extra counts. Verify the input data and logs before using the profile. A discrepancy while recording calls or tracing the original program stops verification before timing.

Set `[plays]` with `native = "never"` to disable ports for a project. The configuration key follows the older native-extension terminology. The CLI flag `--native` selects same-language edits.

## What qualifies a winner

For `speed` and `balanced`, use the speed rule below. For `memory`, `cpu`, `gpu` and `vram` the selected resource must improve beyond the measured noise and required gain, with elapsed time inside the slowdown allowance. [Absolute caps](limits.md) apply to every measured trial run. A `size` or `cost` optimization instead checks staged files, preserves originals and never creates an applicable code patch.

1. Snapshot the project and run a clean baseline. Ask the appropriate adapter for function timings where available.
2. Select a named hotspot or a source file when only whole-workload evidence is available. Prepare a separate checkout for each strategy. Reconstruct the submitted patch in a clean checkout before running it.
3. Run configured checks. In replay mode, capture the original's real calls, hold out examples, and generate boundary inputs. Replay both versions with the same clock, randomness and recorded interactions. Test sensitivity to small deliberate bugs where the syntax permits.
4. Compare exit status, stdout, declared outputs and state. Replay mode also compares observed writes. Interleave baseline, candidate and a second baseline. Reject memory regressions and gains that fail to clear measurement noise and the configured threshold.
5. Rank qualifying trials by the lower confidence bound. When intervals overlap, prefer an in-language solution. This is a conservative selection heuristic. Each interval compares one trial to the original.

Review the standalone HTML report, its zoomable flame graph, `PROOF.md` and raw timings in `report.json`. The 95% lower bound for speedup must exceed both the noise threshold and the configured minimum gain. With 7.4% noise and a 3% minimum time saving, the larger threshold is 1.074×. A lower bound of 1.063× is inconclusive, even if the median improved by 10.9%. When a repeat may help, the CLI suggests more runs. Repeated inconclusive results put the report first.

By default a trial is timed with `runs` runs per side, 7 unless `fast.toml` says otherwise. If the median clears the threshold but the lower bound does not, the same measurement continues once up to `max_runs`, 21 by default, and the verdict uses all of the runs with the same rule. `status --details` and the compact result show `extendedFrom` when that happened. A reading that leans slower or sits inside the noise is not extended. `--runs N` uses exactly N runs and never extends.

Exit code 0 denotes completion, 1 an input or runtime error and 130 an interruption. Exit 3 denotes no verified change for a search or verification, a failed or uncertain regression, an unmet resource or byte limit, or a leak check without a stable result. Read the structured outcome to distinguish these. CLI `--gain 5` means five percent. MCP `gain` takes a fraction.

## Read the report

Run `fast-anything report` to generate an offline HTML report, a JSON file and `PROOF.md` in the session directory. The runtime chart shows every timed run of the original, its repeat control and the candidate on the same scale. Vertical marks show each median. Open a trial to inspect the raw samples and any earlier checks.

Compare a [verified change to Zod](benchmark-zod-source.html) with a [Vue change that stayed inconclusive](benchmark-vue-pairs.html). The Vue trial passed its replay checks. Timing uncertainty kept it from being applied.

## Agents and distribution

See [Agents](agents.md), [Architecture](architecture.md) and [Windows quick start](windows.md). Use `fast-anything mcp --config json` or `fast-anything mcp --config toml` from a project to print the exact command and paths needed to connect. The repository includes four skills, Codex and Claude plugin metadata, and a stdio MCP definition. The platform-specific npm tarball includes the worker built on the packaging host. Build separately on each target platform. Nothing here publishes to a registry.

## Scope of this build

- Read `scan.level` together with `scan.callReplay`. Python and Node use integrated verification. Other stacks can add [call checks and command cases](call-replay.md) to whole-workload comparison. Tiny scripts and runtime-internal frames may yield no named samples.
- The planner orders experiments using measured cost, semantics inferred from the source, compiler availability and build files. A recommendation alone makes no speed guarantee. A compiler on PATH does not establish that the project can link or ship its output.
- Built-in cross-language generation handles the included Python integer-loop pattern for C++, Rust and Zig. Other ports, including Go, require an implementation supplied by a person or agent. Rebuild custom ports after applying their sources. The included reduction recipe also deploys its verified local library. A fallback can mask an unused port, so review the executed path.
- A same-language replay trial can check up to eight named functions together. A port keeps one focus and may add fresh sources under `native/`. Whole-workload trials use a single source file. Nondeterministic output, unsupported effects, large or opaque arguments and changed write patterns can prevent verification. A pass establishes agreement only for the observed cases. Optional commands that were never configured are absent from the evidence.
- Use trusted projects and editors. Copies isolate source edits. Each copy has private package links and caches. External package contents and a linked `.venv` may be shared. Use an isolated environment without editable installs when comparing revisions or verifying whole workloads. Workloads, checks, build scripts and editors retain the machine's permissions. Avoid live credentials and production endpoints. Calls and outputs may contain sensitive data. The local session store retains them until removed. Do not share it. Reports may contain paths, arguments and diagnostic text.

## Development

```sh
npm run check
npm test
npm run test:rust
npm pack
```

The test suite uses real processes, temporary Git repositories and compilers. Keep the machine quiet for timing-sensitive tests. MIT or Apache-2.0. See the included license files and contributors.

See [local validation](validation.md), [the Zod experiment](benchmark-typescript.html) and [an example comparing Python, C++ and Rust](benchmark-windows.html).
