# Real repository scans on Windows x64

We ran the same workload in separate checkouts of each pinned revision. These 108 measurements compare what the profilers can locate and how long a scan takes. Application speedups are measured separately in [the optimization benchmarks](benchmarks.md).

16,916 tracked files across 12 projects. Each scanner ran 3 times per project. The run order rotated each round.

| Scanner | Output matched | Named function every round | Scans with a name | Median scan time |
|---|---:|---:|---:|---:|
| V1 scan | 36/36 | 6/12 | 18/36 | 0.74 s |
| V3 full | 36/36 | 12/12 | 36/36 | 9.74 s |
| V3 quick | 36/36 | 12/12 | 36/36 | 6.23 s |

The last column is the median of the per-project medians. V3 quick had lower median latency in 12 of 12 projects. The median full-to-quick time ratio was 1.61×.

## Source attribution

Each cell lists the top named function by sampled self time among the first ten tracked project rows after sorting each public response. We exclude the added driver, runtime, dependencies, anonymous frames and unresolved V3 symbols. Counts in parentheses show how many rounds selected that name. A dash means no named match qualified. This metric describes coverage. It cannot determine the best edit.

| Revision | V1 scan | V3 full | V3 quick |
|---|---|---|---|
| [colinhacks/zod](https://github.com/colinhacks/zod/tree/3b946107b6c94b2ac8ff9fb451160c34dc4dd794) v4.1.12 | — | `getEnumValues` | `getEnumValues` |
| [date-fns/date-fns](https://github.com/date-fns/date-fns/tree/313b902b9a72c64501074db9bc2b9897d2db5140) v4.1.0 | `addLeadingZeros` | `format` | `format` |
| [immerjs/immer](https://github.com/immerjs/immer/tree/e2d222bd4fb26abded04075c936290715e9ee335) v10.1.1 | — | `finalizeProperty` | `finalizeProperty` |
| [markedjs/marked](https://github.com/markedjs/marked/tree/b4eb83bbb48107720d95162ccecf829ba16be91e) v15.0.12 | — | `_Tokenizer.list` (1), `splitCells` (1), `_Lexer.inlineTokens` (1) | `_Tokenizer.list` (2), `_Lexer.inlineTokens` (1) |
| [vuejs/core](https://github.com/vuejs/core/tree/6eb29d345aa73746207f80c89ee8b37ff7b949c9) v3.5.13 | — | `parseStringStyle` | `parseStringStyle` |
| [tailwindlabs/tailwindcss](https://github.com/tailwindlabs/tailwindcss/tree/b24457a9f4101f20a3c3ab8df39debe87564fe8a) v4.1.11 | — | `parse` (2), `segment` (1) | `parse` (1), `segment` (2) |
| [lodash/lodash](https://github.com/lodash/lodash/tree/f299b52f39486275a9e6483b60a410e06520c538) 4.17.21 | `compareMultiple` | `runInContext.<locals>.compareMultiple` | `runInContext.<locals>.compareMultiple` |
| [moment/moment](https://github.com/moment/moment/tree/485d9a7d709bd5f3869a7ad24630cf0746d072dc) 2.30.1 | `configFromStringAndFormat` | `configFromStringAndFormat` | `configFromStringAndFormat` |
| [networkx/networkx](https://github.com/networkx/networkx/tree/4fa222d2fb157e1b7f8c753c9f92e5907d1ddeb4) networkx-3.5 | `_dijkstra_multisource` | `_dijkstra_multisource` | `_dijkstra_multisource` |
| [pygments/pygments](https://github.com/pygments/pygments/tree/b583de4794e94b4dc4c2da03a7c29f462482293e) 2.19.1 | `get_tokens_unprocessed` | `RegexLexer.get_tokens_unprocessed` | `RegexLexer.get_tokens_unprocessed` |
| [pallets/click](https://github.com/pallets/click/tree/934813e4d421071a1b3db3973c02fe2721359a6e) 8.1.8 | `handle_parse_result` | `Parameter.process_value` (1), `Option.__init__` (1), `Command.parse_args` (1) | `Command.parse_args` (1), `Command.get_help_option_names` (1), `Parameter.type_cast_value.<locals>.convert` (1) |
| [microsoft/vscode](https://github.com/microsoft/vscode/tree/17baf841131aa23349f217ca7c570c76ee87b957) 1.99.3 | — | `fuzzyScore` | `fuzzyScore` |

In at least one full scan, the first same-language plan offered a built-in edit in 2 of 12 projects (zod, vue). Other source changes need a person or coding agent. A proposal still has to pass verification. See the [separate Vue trials](validation.md) for automatic and custom changes.

## Scan latency

Values are elapsed seconds for the CLI to return JSON. Compilation of Fast Anything, cloning the public repository, checking plain output and asking for a plan are outside the timer. The V3 clock includes a private snapshot, baseline run and profiling. Full scans also index the project and may count calls in another run. Quick scans map observed files and omit the extra argument census. V1 uses its own scan pipeline.

| Project | Workload | V1 | V3 full | V3 quick |
|---|---|---:|---:|---:|
| zod | Construct and validate numeric enums of four sizes | 1.53 | 9.17 | 6.98 |
| date-fns | Format 32,000 dates with localized calendar tokens | 0.78 | 12.44 | 7.45 |
| immer | Update 2,000 rows in an immutable inventory | 2.64 | 18.57 | 7.08 |
| marked | Render Markdown with tables, lists and inline links | 0.60 | 5.59 | 3.59 |
| vue | Normalize and serialize 85,000 class and style bindings | 0.56 | 8.31 | 5.49 |
| tailwind | Parse, print and split 60,000 CSS values | 0.53 | 8.85 | 5.09 |
| lodash | Order, deduplicate and group 4,400 sales events | 0.58 | 4.82 | 3.59 |
| moment | Parse, offset and format 16,000 UTC dates | 0.52 | 6.89 | 4.54 |
| networkx | Run 52 weighted shortest-path searches on a 42 by 42 grid | 2.12 | 15.41 | 7.43 |
| pygments | Highlight Python snippets and hash the emitted HTML | 2.16 | 10.31 | 8.66 |
| click | Parse and invoke a command with options 1,800 times | 0.96 | 11.80 | 3.37 |
| vscode | Score 16 search terms against 4,367 source paths twice | 0.70 | 41.50 | 19.73 |

Measurements were taken on one Intel(R) Core(TM) i5-10500 CPU @ 3.10GHz workstation with Node v26.14.0, tsx 4.23.15 and Python 3.15.3. Background activity affected timings. Compare the raw rounds before generalizing.

The TypeScript workloads use `node --import tsx` against the original source. JavaScript runs directly in Node. Python imports the checked-out library. These exercises cover selected operations from each project. For example, the VS Code measurement scores source paths with its search implementation, without launching the desktop application.

## Reproduce

Build Fast Anything from source with `npm ci` and `npm run build`. Use a separate checkout of [V1 v1.8.2](https://github.com/EL4CTEO/fast-anything/tree/27cb75353acedd90265336cb78297d2052f60275) built with `cargo build --release --locked`. The following command downloads the public checkouts into a dedicated local directory and runs their code. Use trusted sources.

```powershell
npm run benchmark:repos -- --v1 C:\tools\v1\fast-anything.exe --rounds 3
node scripts/qa/corpus/summary.mjs target/qa/repositories/comparison.json
```

Append project IDs such as `zod marked vscode` to the first command for a smaller set. The runner compares each clean output with a pinned expectation, then checks the V1 app log and the outputs of the V3 clean, profiled and counting runs. A mismatch or failed scan is retained and makes the command fail. Pinned expectations use trimmed stdout. V3 also checks each observed phase against the exact bytes printed in its clean run. Matching outputs alone cannot prove semantic equivalence.

[Raw rounds, source revisions, executable hashes and workload checksums](benchmarks/repositories-windows-x64.json)
