# Historical pull request study

[Read the offline report](../../../docs/benchmarks/v4-history.html) · [Inspect the numeric evidence](../../../docs/benchmarks/v4-history.json) · [Inspect the pins](sources.json)

We selected seven historical changes with known performance or memory implications. Fast Anything ran its real `pr` command against a local two-commit repository for each pair. The source came from the projects below. Our drivers, inputs, tests and policies define the scope of each result. A review here is a reconstruction of selected code from a change. It cannot establish the performance of a complete product.

## What ran

| Upstream change                                                                                                           | Comparison                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Zod #6519](https://github.com/colinhacks/zod/pull/6519) and [#6543](https://github.com/colinhacks/zod/pull/6543)         | Keep 768 failed parses with large inputs after reading error details. Separately check 320,000 failures using either the flag alone or the issue details.    |
| [Next.js #68743](https://github.com/vercel/next.js/pull/68743) and [#90625](https://github.com/vercel/next.js/pull/90625) | Refresh 32 files in a simulated cache of 12,000 modules, four times. Compare remaining links, their order, parent removal and the final module graph digest. |
| [debug #440](https://github.com/debug-js/debug/pull/440) and [#740](https://github.com/debug-js/debug/pull/740)           | Create 100,000 disabled loggers, call each once, then release it. The second pair spans the mainline commits containing the later fix.                       |
| [VS Code #339459](https://github.com/microsoft/vscode/pull/339459)                                                        | Format 2,048 progress lines with carriage returns. Check every character against the expected output.                                                        |

Zod uses the original V4 runtime, transpiled per module by the locked esbuild version. debug uses the original Node modules and a pinned copy of its `ms` dependency. The optional color helper is omitted consistently. The Next.js and VS Code drivers extract the upstream TypeScript functions they call. The Next.js adapter supplies a private cache and real paths, seven simulated origin modules and a call boundary that accommodates batching. The VS Code driver starts from decoded text. Both include process startup.

A separate probe uses weak references and explicit garbage collection to count live inputs in Zod and loggers in debug. It is independent of the worker’s Windows peak commitment measurement. The memory trials exercise high pressure on purpose. Repeating garbage collection improves repeatability and changes the shape of the workload. These counts describe the selected lifetime and runtime.

## Verify the saved report offline

Use Node 26 from this project, or a supported Node version. This command reads the files and recomputes the numbers without executing upstream code.

```sh
node scripts/qa/history/report.mjs --verify
```

The verifier checks the source manifest, driver and fixture digests, commit pairs, policies, matching command outputs, case counts, test evidence, machine metadata, verdicts and medians. It recomputes the exact median-ratio bootstrap by counting 9-draw resamples by the rank of the median, then combining the independent counts for both groups. The report lists any difference from the CLI’s sampled interval verdict. The verifier checks internal consistency. Anyone able to replace code and evidence together can change a study. Independent reruns provide stronger evidence.

## Reproduce the reviews

Use a clean V4 source checkout with its development dependencies, Node 26, Git, Rust and tar. The archived results use the Windows x64 build of runtime revision `d3d455f`. The current checkout contains the study scripts. Perform runs on an idle machine. Only run sources you trust in a disposable environment. The fetch step contacts GitHub and the npm registry for the pinned files. Later commands verify their hashes before using them. They do not run upstream package installation scripts.

```sh
npm ci
npm run build
node scripts/qa/history/run.mjs --fetch
node scripts/qa/history/run.mjs
node scripts/qa/history/run.mjs --reverse
node scripts/qa/history/repairs.mjs
node scripts/qa/history/repairs.mjs --reverse
```

Each command prints a fresh directory under `target/histories-v4/`. For a quicker reproduction, use `node scripts/qa/history/run.mjs --only debug-440 --kind history`. Use `--cli /path/to/dist/cli.js` on the review and repair commands to pin a staged package. `--prepare` on the repair command performs setup and profiling only. A partial set cannot replace the archived report.

Every history uses the selected revision as written, then a later change uses its own baseline. A negative control changes one note, leaving all code and tests unchanged. Two additional checks expose intentional differences. With a non-origin parent, the Next.js graph changes. Enabling logging after constructing a logger changes the result in debug. Both comparisons should stop with a mismatch. The direct PR command uses `--patch` in all cases. Status 3 can represent a regression, an output difference or an uncertain result. Nothing is applied to an input repository.

Nine original, nine candidate and nine unchanged readings form one timed comparison. We used limits of 15% for elapsed time and 20% for peak commitment, plus 25% for CPU on Next.js and debug. CPU time is informational for VS Code and Zod. Each reviewed pair is tested with the same small fixture test on both sides. The matched cases and independent probes cover specific results. They cannot establish equivalence for all inputs.

## Inspect the edits

- Zod starts from the post-change source of #6519. V4 chooses its own target for a numeric enum workload and applies the membership rule in a private copy. The independent comparator covers 4,100 enum definitions. This edit addresses enum speed. It does not repair the separate error-retention issue.
- VS Code starts from the source before #339459. An agent supplied a separate fast path for ordinary progress output. V4 validates that edit with the captured calls, held-out cases, project checks and repeated timings. The independent comparator checks both the individual function and the combined pipeline. The script runs `git apply --check` on the original full source file after remapping the path. Only the extracted functions are timed.

The report shows all planted-fault outcomes. A surviving or inconclusive mutation leaves a gap. Review the inputs before adopting any patch. A rejected or inconclusive trial returns status 3, leaves the record in its own directory and is reported as such. Always retain both rounds, including failures.

## Assemble a fresh Windows report

To **replace the local evidence files**, pass the four printed directory names in run order. Use the same binary and host throughout. The report expects the Windows commitment counter and matching hashes. Other environments can still inspect the individual JSON records.

```sh
node scripts/qa/history/report.mjs --write review-AAAAAA review-BBBBBB repairs-CCCCCC repairs-DDDDDD
npm run evidence:verify
```

The archived report uses two consecutive, opposite-order rounds on the revised build. Earlier development runs informed the fixtures and are outside these results. Each separate optimization has two sessions, again in opposite order. The verifier checks the source, test, driver and edit digests across successful runs. Results and inconclusive decisions may differ on another machine.
