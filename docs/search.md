# Find a patch worth reviewing

Start with a command that represents real work. This example uses the included invoice project. Run it from a built V4 checkout.

```sh
node dist/cli.js optimize --cwd examples/ts-invoices --native --autonomous --objectives speed,memory --budget 3m
```

V4 measures the original, tries changes in private copies and reports the result. It can leave a patch ready for review, a draft that needs an edit, or an explanation of what stopped the search. Your files stay in place until you explicitly apply a winner. Run trusted workloads only. Project commands still have your user permissions.

## Choose a goal

| What you need | Command flags |
|---|---|
| A faster command | `--goal speed` |
| Lower peak memory, with up to 2% more elapsed time | `--goal memory --max-slowdown 2` |
| A faster command that stays under a fixed memory ceiling | `--goal speed --max-memory 512MiB` |
| A faster command, ranking the passing patches on time and peak memory together | `--objectives speed,memory` |
| Lower CPU time, ranking the passing patches on CPU and elapsed time | `--objectives cpu,speed --max-slowdown 3` |

The **first goal must improve** under the usual verification rules. If you also supply `--goal`, it must match the first entry. Use two to five different entries from `speed`, `memory`, `cpu`, `gpu` and `vram`. A secondary metric can get worse. Use [limits](limits.md) for a hard ceiling on every run. Use [build size and delivery](size.md) separately for `size` and `cost`.

On Windows the memory goal uses committed memory for the entire job. Direct-process working set, where available, appears separately. GPU readings depend on the machine and the program. A missing reading cannot count as a saving.

## What autonomous search does

1. **Start from the measured work.** V4 can use [caller and dependency observations](architecture-insights.md) to suggest experiments. An observation alone never qualifies a patch.
2. **Try local changes.** `--autonomous` enables deep search with six trials and five minutes by default. Change these with `--limit` and `--budget`. [Performance memory](performance-memory.md) can reorder built-in edits for a matching project snapshot. Use `--no-memory` to opt out.
3. **Isolate a failed group.** If a group of at least three built-in edits fails replay, V4 can try smaller groups using eligible individual edits. Fixed scopes stay fixed. The same limits apply to these attempts.
4. **Check the whole command.** The worker checks configured tests and observed behavior, then compares the original, unchanged controls and the trial. A pinned [project plan](checks.md#require-checks-before-a-patch-can-win) adds checks for other workloads. An error, failure or incomplete result keeps that patch out of the ranking.
5. **Leave the decision to you.** With time left and no winner, V4 can prepare a scoped editing copy and a `TASK.md` brief. A deadline stops further trials and checkouts. A completed draft can still be returned. External editing requires an explicit CLI `--agent` selection. MCP never starts an external editor.

## Read the result

- **Verified** means a patch was selected for review. Inspect the patch and the inputs that were exercised. Compare the before and after medians for every goal.
- **Needs an edit** means the returned workspace is ready. Edit only that copy. Use the suggested `verify` command so the exact trial and session are selected.
- **Inconclusive** means the evidence could not identify a winner. Check for missing counters, close results or an expired time budget. A longer, representative workload may resolve noisy measurements.
- **Rejected** means a trial failed a check. Read the failed step and compare the program outputs before changing the trial.

Replace `ID` with the session shown in the result. Keep the same project directory.

```sh
node dist/cli.js status --cwd examples/ts-invoices --session ID --details
node dist/cli.js report --cwd examples/ts-invoices --session ID
node dist/cli.js diff --cwd examples/ts-invoices --session ID
```

After reviewing a winner, use `apply --session ID` in that project. Reverse it with `undo --session ID`. A hand-edited draft needs a fresh `verify` first.

## How several goals are ranked

Only passing trials from the active comparison participate. Each selected metric needs comparable measurements from the same runs, including unchanged controls. Time and resource readings use their own units. Very small CPU or GPU timings and incomplete readings can exclude a patch.

Each metric gets a conservative ratio of original to candidate. A value above one favors the candidate. A gain within control noise earns no credit. The reported medians still show what was measured, including any increases.

V4 keeps alternatives when the measurements leave room for a trade-off. One patch removes another from consideration only when it matches or exceeds its conservative ratios on all selected goals and beats its measured ratio on at least one. The score is the geometric mean of the conservative ratios with equal weight. It serves only to rank patches. A unique top score above one is required. Ties leave the original in place.

In `--json` and MCP results, `decision` explains the selection. `tradeoffs.frontier` lists the remaining choices, `excluded` names trials that could not be compared and `rivals` flags alternatives whose measured score reaches the leader's conservative score. These rankings cannot establish which patch will win on a different workload. A passing trial without a `winner` cannot be applied.
