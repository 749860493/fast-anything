# Fast Anything V4 on three real code changes

A pull request can make one workload faster and another slower. The clearest example here is a historical change to npm’s version parser. On version specifications from VS Code, the same task went from 96.5 ms to 1,494.4 ms. Fast Anything found the change in [`parse()` at line 3](https://github.com/npm/node-semver/blob/f8b8b619e71746a47852a9d301f3087ab311444f/functions/parse.js#L3). Only lines had been removed.

[Recorded reviews and samples](results.json) · [Repository and corpus revisions](pins.json) · [Verifier](evidence.mjs)

## What the reviews found

| Compared revisions                                                                                                   | Task                                            |     Before |      After | Interpretation                                                                                 |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------: | ---------: | ---------------------------------------------------------------------------------------------- |
| [npm/node-semver #541](https://github.com/npm/node-semver/pull/541)                                                  | Recognize exact versions in dependency requests |    96.5 ms | 1,494.4 ms | 15.5× as long. V4 flagged the time and CPU changes.                                            |
| Same change                                                                                                          | Parse resolved versions                         |   700.6 ms |   489.2 ms | The median fell, but the unchanged control was too noisy to clear the time check.              |
| [python-attrs/attrs #1646](https://github.com/python-attrs/attrs/pull/1646)                                          | Convert package records to tuples               |   366.0 ms |   291.2 ms | 20.4% less time with the same tests.                                                           |
| [Shrink Anything change](https://github.com/EL4CTEO/shrink-anything/commit/f223f4ea4d8827fb1c0daa67be8e0f16bfa3310f) | Three scans of the Fast Anything V3 tree        |   968.6 ms |   464.7 ms | 52.0% less time. Peak committed memory rose by 17.6%, with an upper bound above the 20% limit. |
| First proposal versus merged parser                                                                                  | Recognize exact versions in requests            | 1,418.1 ms |   102.1 ms | 92.8% less time.                                                                               |
| Same proposal versus merged parser                                                                                   | Parse resolved versions                         |   444.4 ms |   478.1 ms | 7.6% more time, within the 15% budget.                                                         |

These are measured command durations on one Windows machine. V4 measured the historical changes. A coding agent wrote both local proposals in [prepare.mjs](prepare.mjs). No patch was submitted upstream and no V4 automatic edit is claimed. Each pair gets a fresh baseline, which is why the merged parser has several timings.

### The parser trade-off

- [VS Code’s pinned npm lock](https://github.com/microsoft/vscode/blob/bb42e51de924404d1562cdfab8794778cfdae158/package-lock.json) supplies 1,670 resolved versions and 2,874 dependency requests. Only 120 requests are exact pins. The task calls `parse` to recognize exact versions. Range resolution and installation are outside this test.
- Each command checks every result, then parses the resolved versions 1,000 times or the requests 180 times. In a separate synthetic test with surrounding spaces, the old parser accepted zero inputs and the merged parser accepted 1,670. V4 reported the difference. The change could be intentional.
- The [first local proposal](prepare.mjs) avoids throwing a constructor exception for impossible first characters when options are absent. It keeps the merged parser's handling of whitespace. [compare.mjs](compare.mjs) checked 84,200 inputs and options, including all 65,536 leading UTF-16 code units with a fixed suffix. Its results matched the merged parser for every case. Other inputs and debug logging remain outside this check.
- Compared directly with the pre-merge parent, the proposal took 25.3% less time on resolved versions and 8.3% more time on dependency requests. The short CPU readings on the latter were inconclusive even in the unchanged control. We kept both results and added a separate control and comparison at 1,800 repetitions with the same limits. The unchanged long test passed. The first proposal took 402.3 ms against 299.0 ms for the pre-merge parent, 34.6% longer. V4 rejected it on that workload.

### The second proposal

The revised guard checks for the start of a numeric major, minor and patch before calling the constructor. It applies only with default options. The constructor still validates the full version. The agent ran the same 84,200 comparisons and added 2,160 combinations of padding, prefixes, numeric fields and suffixes. All 86,360 matched the merged parser. The 24 upstream function test files also passed on the parent, merged version and local revision.

| Baseline         | Workload                               |     Before |  Revised | What V4 reported                                                               |
| ---------------- | -------------------------------------- | ---------: | -------: | ------------------------------------------------------------------------------ |
| Merged parser    | Dependency requests                    | 1,405.0 ms |  83.9 ms | 94.0% less time. Peak committed memory fell from 32.8 to 29.2 MiB.             |
| Merged parser    | Resolved versions                      |   443.1 ms | 498.7 ms | 12.5% more time. The 95% upper bound of +14.93% narrowly stayed within budget. |
| Pre-merge parent | Dependency requests                    |    93.0 ms |  83.3 ms | 10.4% less time. CPU noise still prevented an overall pass.                    |
| Pre-merge parent | Resolved versions                      |   639.0 ms | 496.8 ms | 22.3% less time. All limits passed.                                            |
| Pre-merge parent | Dependency requests, 1,800 repetitions |   304.0 ms | 230.5 ms | 24.2% less time and 23.8% less CPU time. All limits passed.                    |

The extended check makes 5,173,200 timed parser calls plus a verification pass. The local revision recovered the range-heavy case and kept the original improvement for resolved versions versus the parent. Relative to the merged code, it cost extra time on resolved versions. A maintainer can weigh that trade-off for their callers.

### Protected inputs and repeatability

For **attrs**, the original change also edited `tests/test_funcs.py`. V4 held the review as inconclusive. The separate matched comparison uses the newer tests on both sides. Its driver checks eight conversion cases and converts 893 package records with 2,874 dependency edges 120 times.

For **Shrink Anything**, the original change updated `Cargo.toml` and `Cargo.lock`. V4 flagged both as protected inputs. A separate comparison holds the newer files constant on both sides. The measured command runs `scan --json` on a disposable [V3 source snapshot](https://github.com/EL4CTEO/fast-anything/tree/77167b987b3c7a76488c108a3254a2ec99c476f5). The strict byte comparison found that even the baseline can reorder equally ranked duplicates. The timed comparison orders only contiguous ties on both upstream sort keys, reclaim and first path. It keeps every field and checks each scan. This measures equality under that ordering rule. Raw output is still unstable. Across 16 preliminary scans, the original revision returned two byte sequences. The tie-aware comparison produced one digest across both revisions. The tree contained 357 files and 128,196 lines. Both versions reported 10 suggestions and 12 duplicate groups.

Peak committed memory grew from 90.4 to 106.3 MiB. The exact upper bound alone was 19.993%, while the sampled bound reached 20.077%. The wider interval crossed the 20% budget, so V4 kept the result inconclusive.

## Reading the evidence

The archive includes 17 reviews and 513 measured command executions across 19 timed workload comparisons. The five unchanged workload controls produced four passes and one inconclusive CPU check. No unchanged control was flagged as a regression. The independent recount differed on one of 57 metric rows, the conservative Shrink Anything memory decision above.

Each timed comparison uses nine interleaved runs per group for the original, unchanged control and submitted code. Separate control reviews modify only a note. Command durations include startup. Time, peak committed memory across the Windows job and CPU time have fixed growth limits of 15%, 20% and 25%. Peak committed memory can differ from resident RAM. Required intervals retain the more conservative bounds and noise of the sampled and exact median bootstraps. The offline check recomputes medians, 95% limits and control noise by independent rank counting. It rejects a decision stronger than that calculation supports.

The archive uses the final build and records all outcomes of the defined cases, including the failed proposal and inconclusive controls. Earlier calibration runs exposed a lost Git executable bit on Windows, missed attribution for deletion-only edits, and a sampled CPU interval that was too narrow. The test suite keeps the CPU sample that reproduced the disagreement. The longer request cases use the same commands and budget rules with a longer loop.

The reviewed sources and data are pinned. The machine was a Windows x64 desktop with an Intel Core i5-10500 and about 16 GiB RAM. It used Node 26.15.1, Python 3.15.3 and Rust 1.100.1. The release build used four Cargo jobs, 16 codegen units, LTO off and no incremental compilation. Real histories and inputs run under custom drivers. These numbers do not estimate the performance of VS Code, npm installs or customer applications.

The SHA-256 of the archived JSON is `46e5d4ba894446ddbfb9e428a54e6df294359f86aa709fb24d369a9fe933adff`.

## Reproduce

Verify the archived results offline from the project root after installing development dependencies.

```sh
node scripts/qa/field/evidence.mjs --verify scripts/qa/field/results.json
node --test tests/v4-field.test.mjs
```

For a fresh run, use a full checkout with the pinned V3 commit, Git, Node, Python available as `python`, Cargo and a native linker. Use an isolated machine suitable for running the reviewed source. Warm the target platform's Cargo cache with `cargo fetch --locked` in a disposable checkout of the pinned Shrink Anything revision. Cargo runs offline during measurement. Review the pinned sources before executing them.

```sh
npm ci
npm run build
node scripts/qa/field/run.mjs --fetch
node scripts/qa/field/run.mjs --preview
node scripts/qa/field/run.mjs
node scripts/qa/field/compare.mjs review-XXXXXX
node scripts/qa/field/evidence.mjs --save new-review.json review-XXXXXX
node scripts/qa/field/evidence.mjs --verify target/field-v4/new-review.json
```

Replace `review-XXXXXX` with the printed directory name beneath `target/field-v4`. Every live review checks a dry run before execution. Use `--only semver`, `--only attrs` or `--only shrink` to inspect one project. The saved study needs the complete set of cases. The verifier accepts multiple directories from the same build and machine. A fresh run may produce different timings and decisions.
