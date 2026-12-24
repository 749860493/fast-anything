# Comparing Fast Anything V3 and V4 scan latency

This experiment times the scanner on selected workloads in 12 pinned public
repositories. Each driver exercises one operation. For example, the VS Code
driver scores source paths with its search implementation. These times describe
the cost of scanning that operation and say nothing about the speed of a code
change.

## Reproduce the table offline

Run from the root of this repository with Node.js 24.14 or newer. The summary
and tests use the published observations, [manifest](revisions.json) and
[drivers](drivers/). They need no upstream checkouts or built scanner.

```sh
node scripts/qa/corpus/summary-v4.mjs docs/benchmarks/v4-initial-windows-x64.json
node scripts/qa/corpus/summary-v4.mjs docs/benchmarks/v4-windows-x64.json
node --test tests/v4-benchmark-evidence.test.mjs
```

Both the [quieter comparison](../../../docs/benchmarks/v4-windows-x64.json)
and the [initial report](../../../docs/benchmarks/v4-initial-windows-x64.json)
contain 216 scans each across two modes, three scanner conditions and three
rounds per project. Pass another completed comparison file to the same summary
command to inspect that run separately.

## What was measured

- Each observation is elapsed wall time in rounded milliseconds from launching
  the Node CLI through process exit with JSON output. This includes startup,
  a private snapshot, workload execution, profiling, source analysis and
  reporting. Building the scanners, fetching repositories, checking the plain
  workload and requesting a native plan happen outside the timer.
- Full scans map the project and may run an extra call census. Quick scans map
  observed sources and omit the census. The runner alternates mode order and
  rotates V3 through the three positions. Within each project, mode and round
  the first V4 scan starts with an empty source index and the second can reuse
  it. A warm quick scan can encounter additional files. OS caches remain intact,
  so fixed cold-before-warm order can also favor the second scan.
- For each project and mode, take the median time for V3, V4 cold and V4 warm
  separately. A saving is `100 × (1 − V4 median / V3 median)`. The headline is
  the median of those percentages, giving each project equal weight. For even
  counts use the mean of the middle two. Ties count as zero saving and never as
  wins. Negative savings stay in the table. Round for display only.
- Each scan must pass the driver's trimmed stdout check for every observed
  clean, profiled and census run. The scanner also compares the profile and
  any census against the clean run. Attribution counts the first known named
  function among the ten tracked rows with highest positive self time. Plan
  coverage counts selected tracked files. Neither metric certifies an edit.

The summary rejects incomplete schedules, mismatched workload hashes, failed
checks, impossible timings or cache counts, and stored medians that disagree
with the rounds. The published file test also pins the initial observations
independently of whitespace. Consistency checks cannot authenticate arbitrary
new measurements. Inspect individual rounds and build fingerprints before
comparing machines or releases. Three observations give limited information
about background noise and no confidence interval.

## Collect a fresh comparison

Use an idle machine, trusted sources and separate built V3 and V4 checkouts.
From V4, install the locked dependencies and build with `npm ci` and
`npm run build`. The following command downloads and runs upstream code using
Git, Python, Node and the local TypeScript loader.

```sh
npm run benchmark:v4 -- --v3 /path/to/built-v3 --rounds 3 --name comparison-01
node scripts/qa/corpus/summary-v4.mjs target/qa/repositories/comparison-01.json
```

Use a fresh `--name` each time. For a smaller run, append `--mode quick zod marked`
or select `--mode full`. Keep incomplete runs separate. Review local logs and raw
metadata before sharing. Only the Markdown summary omits machine details, source
paths and function names by design.
