# VS Code path scoring

This study runs VS Code's [fuzzyScore](https://github.com/microsoft/vscode/blob/b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97/src/vs/base/common/filters.ts#L732) over its own tracked paths. Fast Anything profiles the command and tries its built-in `string-scan` rewrite on [isPatternInWord](https://github.com/microsoft/vscode/blob/b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97/src/vs/base/common/filters.ts#L680). The study measures a batch of path searches, including Node startup, TypeScript loading, file list parsing, case folding, scoring, sorting and hashing. It does not measure editor startup or end-to-end Quick Open latency.

## Reproduce

Use Git, a built Fast Anything V4 checkout with its locked dependencies and a trusted clean VS Code checkout. The development run used Node 26.15.0 and tsx 4.23.16. The harness does not install dependencies, run package lifecycle scripts or fetch source. From the V4 root, with the specified commit checked out at `target/feats/r/vscode`, run

```sh
node scripts/qa/feats/vscode/reproduce.mjs --check-only
node scripts/qa/feats/vscode/reproduce.mjs --runs 11
node scripts/qa/feats/vscode/reproduce.mjs --sparse --runs 11
```

Use `--source DIR` to point to a different clean checkout of the same revision. Run each timed study on an idle machine. Each invocation prints a new directory under `target/feats/code-lab/`. It stages the 165 common modules, the upstream filter suite, its support files and license in a disposable project. The project reuses the repository's tsx installation. V4 state and temp files stay in the study directory. The harness requests low scheduling priority.

## Scoring algorithm experiment

The default run tests the automatic helper edit. The `--sparse` study tests a separate agent-written change to `fuzzyScore`. It reuses the same 165 modules, 22,589 paths, 68 queries and unmodified workload. The original, unchanged control and edited version run in the same V4 verification. Both experiments start from upstream code. Their speedups cannot be multiplied.

The sparse scorer keeps only winning diagonal entries and a score and predecessor for the first gap immediately after each win. Later gap cells have the same score and destination until another diagonal wins. The left-left tie rule needs a separate candidate for an adjacent earlier win. Backtracking uses the stored span and the same preference for a longer contiguous suffix. The change also classifies ASCII separators once and keeps the existing handling for other characters. It retains the full algorithm for debug mode and nonstandard bounds. The scorer still runs on every path for every query. It does not cache previous searches.

V4 profiles the scorer. Because this edit introduces new private scratch storage and a helper, it is verified at the whole-command level, with the full ordered-output digest and the tests below. The reference and candidate also run through `differential.mjs`, which compares every result for 271,335 separate deterministic calls. Those include nonzero offsets, case, ties, UTF-16 halves, Unicode, dense matches, cutoffs, every option combination and 420 retained outputs. Both source SHA-256 values must match the verified patch. These checks are outside the timed command.

The built-in trial ran in 1.747 s against 1.844 s. The sparse trial ran in 0.844 s against 1.975 s on the study machine. A separate three-run discovery for the helper was inconclusive. The short test cannot replace either complete trial.

## Workload and checks

The pinned [VS Code revision](https://github.com/microsoft/vscode/tree/b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97) identifies itself as 1.151.0. All 22,589 paths come from `git ls-files -z`, in Git order with forward slashes. The 68 queries are synthetic. Five typed searches cover every prefix of `quickInput`, `terminalService`, `notebookEditor`, `settings.json` and `extHost`. Nine additional queries include filenames, partial paths, an abbreviation and a miss. See [the runner](./reproduce.mjs) for the full list.

Every query scores every path anew. There are 1,536,052 scorer calls per command. The scorer itself can return early and caps search strings at 128 UTF-16 code units. The workload passes the options used for [one prepared query piece](https://github.com/microsoft/vscode/blob/b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97/src/vs/base/common/fuzzyScorer.ts#L334) and ranks all hits by descending score with Git order as the tiebreaker. The queries are passed directly. No UI, filesystem enumeration during timing, query normalization, history, editor-specific ranking, incremental cache or previous-prefix filtering is modeled.

Before the scan, a separate loop over the original scorer records every returned tuple and every undefined miss in a compressed, local V8 file. The untimed check compares each call against that reference, including score, start and every matched position. It separately compares the complete ordered results against a stable sort of the reference. It also checks bounded UTF-16 subranges and runs VS Code's unchanged [filters.test.ts](https://github.com/microsoft/vscode/blob/b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97/src/vs/base/test/common/filters.test.ts) via a Node test adapter. The suite contains one pre-existing skip. The checks cover this input set and selected edge cases. They cannot establish equivalence for all possible inputs.

Each timed command prints counts and a SHA-256 digest of the paths and ordered per-query results, including the path index and every score field. The default runner requests a full V4 scan, requires a measured hotspot and focuses one native trial on the helper. V4 supplies the rewrite, tests, replay and timing verdict. The runner also compares the candidate independently after verification. Inspect `scan.json`, `go.json` (or `verify.json` and `differential.json`), `queries.json`, both TAP logs and `result.json` in the printed directory. Preserve all runs, including rejections and incomplete runs. Exit code 3 reports an unsuccessful trial. A failed assertion or command is a harness or verification error. Only complete results with a V4 `keep` verdict support a performance claim.
