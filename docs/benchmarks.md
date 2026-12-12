# Benchmarks

These measurements were taken with the 3.0.0-alpha.2 build on one Windows x64 machine with an Intel Core i5-10500 and Node 26.14.0. Times include launching the program and producing the result. Builds, profiling and correctness checks run separately. Each comparison interleaves the original, the trial and a second original. The ratio is the original median divided by the trial median. The uncertainty interval and the noise estimate come from resampling the measurements.

[Raw seconds, replay counts and historical attempts](benchmarks/windows-x64.json) · [Compiled Zod report](benchmark-typescript.html) · [Zod from source](benchmark-zod-source.html) · [Vue trial comparison](benchmark-vue.html)

| Workload | Runs per side | Before | After | Speed ratio with 95% interval | A/A noise | Peak memory ratio |
|---|---:|---:|---:|---:|---:|---:|
| Zod numeric enum schemas | 21 | 676.5 ms | 396.1 ms | 1.71× (1.68–1.74) | 2.9% | 0.99× |
| [Zod 4.1.12 from TS source](benchmarks/zod-confirmation-windows-x64.json) | 45 | 1,193.2 ms | 910.4 ms | 1.31× (1.26–1.33) | 5.3% | 1.01× |
| [Vue shared, custom change](benchmarks/vue-custom-windows-x64.json) | 21 | 363.4 ms | 322.0 ms | 1.13× (1.11–1.15) | 2.9% | 0.99× |
| TypeScript invoices | 9 | 1,299.0 ms | 277.0 ms | 4.69× (3.73–6.00) | 35.5% | 0.74× |
| TypeScript ordered deduplication | 9 | 475.3 ms | 164.2 ms | 2.89× (2.31–3.17) | 16.7% | 1.00× |
| Python ordered deduplication | 9 | 724.0 ms | 88.2 ms | 8.21× (7.76–8.93) | 13.4% | 1.01× |

## Repository scans

The [V1 and V3 comparison](repositories.md) covers JavaScript, TypeScript and Python with 108 scans across twelve pinned projects. The timing table above measures application workloads. The comparison measures how long the scanners take and which functions they can identify.

## Three experiments on Vue

Vue’s shared helpers normalized 85,000 class and style combinations. The [first edit](benchmarks/vue-source-windows-x64.json) replaced one repeated regular expression split. Its median dropped from 386.2 ms to 360.2 ms, with 9.7% control noise and a 1.02–1.18× interval. The result was **inconclusive**.

A [custom patch](benchmarks/vue-style.patch) used a simpler path for ordinary declarations. It retained the original parser when comments or parentheses could affect semicolon handling. Each trial had its own control measurements. The second change passed the timing threshold, 30 replay cases and 57 upstream tests. See [both trials and the flame graph](benchmark-vue.html) and [the verification procedure](validation.md).

The new [automatic parser](benchmarks/vue-pairs-windows-x64.json) preserved all 57 shared tests. On 45 runs per side its 95% interval was 1.063–1.196×. The lower bound missed the 1.074× noise threshold. It remained inconclusive, including in its earlier 21-run series. The [offline report](benchmark-vue-pairs.html) shows all three timing distributions.

The HTML reports show project checks configured inside Fast Anything. For these source experiments we ran Vitest separately on exact copies of the original and trial sources. Each JSON file records the patch hash, the test counts and the digest of the emitted TypeScript declarations.

## What changed

**Zod 4.6.7** is an external library copied from its npm release. The test focuses on large numeric enum schemas. The patch indexes repeated reverse-mapping checks in `getEnumValues`. It passed seven upstream suites with 237 tests, edge checks and 44 replayed cases. The first nine-run comparison was inconclusive because the original fluctuated substantially. The result above uses a subsequent 21-run verification of the same patch with the same threshold. Both results are in the raw data. See [validation](validation.md) for the precise workload and limitations.

Zod 4.1.12 ran directly from the upstream source through `tsx`. A separate [21-run experiment](benchmarks/zod-source-windows-x64.json) on the same patch measured 1.30×. Both sessions kept their initial inconclusive attempts. The original and edited source each passed 766 tests in the Classic suite.

The remaining workloads are deliberately small demonstrations from this repository. The invoice example reuses one number formatter per call and indexes allowed accounts in a second file. Both functions are verified separately and timed together. Its substantial control noise makes the exact ratio less precise. The deduplication examples preserve first-occurrence order while avoiding repeated list searches. These examples have different inputs and runtimes. Their ratios do not compare one language with another.

The GIF shows a separate live run of the invoice demo. Startup, machine load and sample count vary between runs. Its waiting time is compressed.

## Reproduce

From the repository root, build once and run the three bundled workloads in fresh directories. Python must be available as `python`.

```sh
npm ci
npm run build
npm run benchmark -- --runs 9
```

The runner below covers the compiled Zod release and the three examples. Use the [source trial instructions](validation.md) for Zod 4.1.12 and Vue. To include the compiled library, prepare a disposable copy. The setup command installs the test and build dependencies inside that directory.

```sh
node scripts/qa/zod.mjs target/case-zod
node dist/cli.js go --native --cwd target/case-zod --limit 1 --runs 21
npm run benchmark -- --runs 9 --zod target/case-zod --zod-session ID
```

Replace `ID` with the returned session ID. Omit `--zod-session` to measure all four workloads with the same run count. The runner writes a fresh JSON result under `target/benchmarks`. It retains inconclusive and rejected timings. Each timing applies only to its tested commands and inputs. Rerun a representative workload from your own project before deciding whether to keep a patch.
