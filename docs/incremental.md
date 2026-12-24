# Incremental source indexing

Each replay scan measures the workload again. The Rust worker can reuse the Python, JavaScript and TypeScript source analysis from an earlier snapshot of the same project. It never uses an index as evidence of runtime, call counts, output agreement or a verified improvement.

## What changes between scans

1. The worker discovers eligible files in the new private checkout. The language list, include and exclude patterns, ignore rules, file size limits and generated-file filters still apply.
2. For every candidate, it reads the current bytes. Matching relative path, language, BLAKE3 content fingerprint and extractor version allow it to reuse the extracted symbols, imports, calls and effects. Changing timestamps alone leaves the fingerprint intact. In a full scan, a rename counts as one removal and one new parse.
3. It resolves imports and calls again across the current files. An unchanged caller can lose an edge when a definition disappears. The worker refreshes the map if any files changed or left the selection.
4. The worker looks up hot functions through a path table and builds symbol tables only for files reached during the lookup. It visits each dependency at most once per root. Global effects propagate through calls. Effects on a function's own parameters and receiver stay local.

A full scan indexes the source tree before profiling. A quick scan uses paths from the current probe and skips directories with no observed files. The two modes have separate caches. When a build emits extra JavaScript, the worker reads observed generated modules for runtime mapping separately from the source cache.

### Quick scans and package context

Along the ancestor directories of eligible observed sources, the worker also considers Python `__init__.py` files or JavaScript and TypeScript `index.*` modules. It adds at most 128 such files and 4 MiB of source per scan, respecting the same filters and file limits. They count toward the current file total. This can resolve calls through a package root or a re-export without following an entire import tree.

Quick results cannot establish purity. Dependencies outside those directories or beyond the budget can remain unresolved. When a direct wildcard source is missing, the partial resolver withholds the wildcard edge instead of selecting the only visible candidate. Use a full scan to inspect a complete dependency map.

When space permits, the quick cache retains metadata from earlier probes. Switching workloads or getting no samples does not mark unobserved files as removed. Only the current selection enters the graph, and a returning file must pass the content and extractor checks again. A deletion outside the current selection can therefore go unnoticed until another probe requests the old path.

## Reading the result

Replay scan JSON includes an `index` object. The source file count is `parsed + reused`.

| Field | Meaning |
| --- | --- |
| `parsed` | Files parsed during this scan, including best-effort parses of broken syntax. |
| `reused` | Files whose previous source metadata passed the checks. |
| `removed` | Previously indexed files that are now missing, excluded or skipped. Quick scans count only paths requested by the current probe or selected for package context. |
| `seconds` | Current wall time for discovery, cache I/O, source hashing, parsing and resolution. It excludes workload measurement and snapshot creation. |
| `cache` | `cold` on first use, `warm` when a previous map loaded, `rebuilt` after invalid or incompatible data, or `unavailable` when storage could not be used or updated. |

A warm map can still need a full reparse if every file changed. When a map cannot be read or saved, the worker reports zero removals. The parsed and reused counts still reflect the work performed in this scan.

## Storage and recovery

The project vault is under `$FAST_ANYTHING_HOME/v4/<project-hash>` or `~/.fast-anything/v4/<project-hash>` by default. It lives outside the checkout. The worker maintains `index-full.faidx` and `index-quick.faidx`, each limited to 128 MiB and 100,000 files. An unchanged scan leaves its cache file untouched. A changed scan writes a temporary file beside the old map and replaces it atomically. If a combined quick map exceeds the budget, the worker retries with only the current selection. If the current map still cannot be saved, the previous file stays intact and the scan reports `unavailable`.

Each file contains one JSON source record per line followed by a binary BLAKE3 checksum. The checksum covers the records, format version, extractor version and canonical cache path, including the project and mode. The worker verifies it before decoding the records. The per-source fingerprint uses the first 16 hexadecimal characters of BLAKE3 over the raw file. The checksum detects corruption, so keep the vault private and trusted. Records can contain source fragments such as default values, annotations and effect evidence.

Deleting either cache file while no scan is running forces a fresh index for that mode. Session history and patches are separate.

## Reproducing the measurements

Run the focused benchmarks from a stable checkout so the files stay unchanged throughout the comparisons.

```sh
cargo test --release -p fa-graph incremental_index_benchmark -- --ignored --nocapture
cargo test --release -p fa-worker hot_dependency_benchmark -- --ignored --nocapture
```

The index benchmark reads this repository's `src/` directory and generates a temporary mixed Python and TypeScript project. It compares a fresh in-memory build, a first persistent build and unchanged scans, checking graph equality. It also measures a single-file edit in the generated project. The dependency benchmark compares effect labels with `Graph::deep_effects` on 1,000 cyclically connected modules with 32 hot roots. Both benchmarks isolate analysis work. Workload execution, checkout creation and proof can dominate an end-to-end scan.
