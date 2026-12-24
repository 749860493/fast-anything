# What V4 caught in historical pull requests

Fast Anything reviewed selected code from seven changes to four open-source projects. We ran each comparison twice on one Windows machine, reversing the order the second time. These results cover the tasks below. The projects are independent of Fast Anything.

[Open the offline report](v4-history.html) · [Raw JSON](v4-history.json) · [Reproduce the study](../../scripts/qa/history/README.md)

## Same output, higher cost

| Change | Task | Metric | Round A | Round B | Verdict A / B |
| --- | --- | --- | --- | --- | --- |
| [Zod #6519](https://github.com/colinhacks/zod/pull/6519) | Keep validation errors | Peak commitment | 35.5 MiB → 182.0 MiB (+412.2%) | 35.6 MiB → 182.1 MiB (+411.6%) | Over limit / Over limit |
| [Next.js #68743](https://github.com/vercel/next.js/pull/68743) | Refresh cached files | Elapsed time | 208.4 ms → 551.3 ms (+164.5%) | 211.9 ms → 555.2 ms (+162.0%) | Over limit / Over limit |
| [debug #440](https://github.com/debug-js/debug/pull/440) | Release unused loggers | Peak commitment | 24.4 MiB → 99.3 MiB (+306.7%) | 24.4 MiB → 99.0 MiB (+305.4%) | Over limit / Over limit |

The Zod task kept 768 failed validation results. The Next.js task refreshed 32 files in a simulated cache of 12,000 modules four times. The debug task created 100,000 disabled loggers and dropped its references. Windows commitment measures the memory Windows promises to back. Physical memory use may differ.

## What happened after the maintainers changed the code

- [Zod #6543](https://github.com/colinhacks/zod/pull/6543) changed peak commitment by **−80.3%** and **−80.4%**. The separate retention probe counted 0 → 768 live objects across the earlier change and 768 → 0 across this fix.
- [Next.js #90625](https://github.com/vercel/next.js/pull/90625) changed elapsed time by **−58.9%** and **−60.2%**.
- [debug #740](https://github.com/debug-js/debug/pull/740) changed peak commitment by **−22.4%** and **−22.9%**. The separate retention probe counted 0 → 4096 live objects across the earlier change and 4096 → 0 across this fix.
- [VS Code #339459](https://github.com/microsoft/vscode/pull/339459) changed elapsed time by **−89.7%** and **−89.9%** on 2,048 lines of notebook output.

Each upstream fix has its own baseline. The percentages describe individual measurements. A reviewer can inspect every metric, including uncertain verdicts, in the offline report.

## Controls and limitations

- **0 false alarms in 22 unchanged workload checks.** 20 passed and 2 were uncertain. This small, selected sample gives no general false alarm rate.
- **4 of 4 behavior differences detected.** A new logger setting and a cache graph with another parent produced different results in both rounds. Each comparison stopped before reporting speed.
- **0 verified automatic patches in 14 historical reviews.** Detecting a regression does not guarantee a safe rewrite.
- Each timed comparison uses nine original runs, nine unchanged controls and nine candidate runs. Medians include startup. The independent exact recount changed 0 metric verdicts. The offline report preserves the CLI decisions.

## Two separate edits, tested twice

| Task | Edit by | Elapsed time | Speedup | Peak commitment | Independent check | Planted faults caught |
| --- | --- | --- | --- | --- | --- | --- |
| Zod enum validation · A | Fast Anything | 1.012 s → 777.2 ms | 1.30× | 182.1 MiB → 180.7 MiB | 49,184 parses | 3 / 3 |
| Zod enum validation · B | Fast Anything | 960.0 ms → 742.6 ms | 1.29× | 182.2 MiB → 181.3 MiB | 49,184 parses | 3 / 3 |
| VS Code notebook text · A | Coding agent | 982.0 ms → 83.7 ms | 11.74× | 92.3 MiB → 33.2 MiB | 203,530 comparisons | 2 / 3 (1 uncertain) |
| VS Code notebook text · B | Coding agent | 973.3 ms → 83.5 ms | 11.65× | 92.2 MiB → 33.2 MiB | 203,530 comparisons | 2 / 3 (1 uncertain) |

The automatic Zod edit speeds up enum construction. It does not repair the separate error-retention issue. The agent used an independent edit for ordinary VS Code progress text. V4 checked each in private copies. An automatic pull request suggestion requires every planted fault to be caught. A local trial can still be considered by a reviewer. Trial B repeated both experiments in reverse order.

Run `node scripts/qa/history/report.mjs --verify` to check the saved evidence offline.
