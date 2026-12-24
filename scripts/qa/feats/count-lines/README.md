# Counting lines in two VS Code files

This study isolates [VS Code’s `countLines` helper](https://github.com/microsoft/vscode/blob/b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97/src/vs/workbench/contrib/terminalContrib/chatAgentTools/browser/tools/consoleCompactor/consoleCompactor.ts#L121). A small driver reads two unmodified tokenizer tables from the same commit once each, counts lines and prints both counts. Timing includes Node startup, TypeScript loading, file reads and output. It excludes the editor and tokenizer. Fast Anything selects its built-in `split-count` edit for the specified helper. The edit counts newline positions without allocating an array of lines.

## Reproduce

Use Git, a built V4 checkout with locked dependencies, Node 26.15.0 and a trusted [VS Code 1.151.0 checkout at the pinned revision](https://github.com/microsoft/vscode/tree/b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97). From the V4 root, with that checkout at `target/feats/r/vscode` or supplied via `--source DIR`, run

```sh
node scripts/qa/feats/count-lines/reproduce.mjs --check-only
node scripts/qa/feats/count-lines/reproduce.mjs
```

The first command checks the Git revision, source and file hashes, nine edge cases and the exact output. The script reads pinned Git blobs, preserves the helper body with CRLF line endings and adds an export. An independent byte count checks both line counts. The files total 5,295,048 bytes and contain 100,256 and 199,998 lines.

The second command also runs `go --native --goal memory --focus counter.ts::countLines --limit 1 --runs 11 --json` on a fresh project. Use an idle machine. Each invocation prints its directory under `target/astra-auto-ram/`. A completed trial writes a portable `result.json` there. Other scratch files contain local code and paths. Exit code 3 means the CLI did not keep the edit. V4 tests the edit in a private copy and leaves the checkout untouched.

Add `--auto` to the second command to test discovery without specifying a function. The recorded arguments show whether the target was specified. On Windows, recent workers also report the direct Node process’s peak working set as `resident`. V4 still bases its memory verdict on the peak committed memory of the entire command.

## Automatic discovery

The [automatic run](./automatic.json) omitted `--focus` and `--strategy`. The CLI selected the helper, proposed the same patch as the two earlier studies and verified it in one attempt. On Windows, the Node process’s median peak working set fell **21.8%**, from **91.01 to 71.18 MiB**. Peak committed memory for the whole command fell **41.3%**, from **49.49 to 29.07 MiB**. Median elapsed time went from 84.49 to 61.56 ms. These are different counters from the same 33 runs.

The study uses a fresh Node compilation cache in its private directory. The warm state of this cache and the runtime can affect process memory. The numbers cover only this workload. They do not predict how much memory the VS Code editor would use.

## Earlier measurements with the helper specified

| Run                                  | Median peak memory | Reduction | Median elapsed    | V4 verdict |
| ------------------------------------ | ------------------ | --------- | ----------------- | ---------- |
| [Pilot](./result.json)               | 49.55 → 29.09 MiB  | 41.3%     | 118.84 → 95.43 ms | Keep       |
| [Rebuilt worker](./replication.json) | 49.55 → 29.15 MiB  | 41.2%     | 84.82 → 62.66 ms  | Keep       |

The pilot used the earlier V4 worker with the latest TypeScript rewrite at capture. Both runs produced the same patch. Compare times within a row because baseline speeds differed. Windows measured peak committed memory for the command’s job (`PeakJobMemoryUsed`). This measurement cannot predict the editor’s resident memory.

Both records retain all 11 samples per group for the original, unchanged control and edit, in bytes and seconds. In both runs V4 verified exact output, ran the tests, replayed 22 recorded and 64 generated calls and caught three planted errors. The results cover this isolated workload on one machine.

## Simulated pull request

Use the pinned checkout and toolchain described above. Run `node scripts/qa/feats/count-lines/review.mjs`, optionally with `--source DIR`. The script creates an isolated repository in `target/pr-review` and verifies the reference helper, input hashes, test cases and output. It sends nothing to GitHub.

The baseline is the previously verified single-pass implementation. A local three-commit branch adds documentation, restores the original VS Code helper and edits documentation again. This deliberately reintroduces the allocation in the second commit. Fast Anything must locate that transition, measure the changed function, and independently produce the reference patch. The script checks the exact SHA-256, runs `git apply --check` and requires a clean checkout afterward.

The local evidence folder contains the simulated commit IDs, the review report and any verified patch. Results are specific to this workload. As with all measured reviews, a noisy run can be inconclusive. The [pull request guide](../../../../docs/pull-requests.md) explains the gates.
