# Historical retention in debug

[overflowz reported the problem](https://github.com/debug-js/debug/issues/678) when a function created a logger on each call. [Qix- fixed it in PR 740](https://github.com/debug-js/debug/pull/740), announced in [debug 4.3.0](https://github.com/debug-js/debug/releases/tag/4.3.0). Fast Anything V4 reproduced this historical case with the package's public API. The fix is upstream's work.

In [4.2.0](https://github.com/debug-js/debug/blob/80ef62a3af4df95250d77d64edfc3d0e1667e7e8/src/common.js#L129), a module-level array kept a strong reference to each logger. The workload creates and calls a new logger for the same disabled namespace each time, with no explicit `destroy()`. It returns `shipping:request:off`. [The upstream change](https://github.com/debug-js/debug/commit/2b49ba575c21d510c0f4e6fae381705d36378309) removed the registry and checked enablement on demand.

## Reproduce from a built V4 checkout

Use Node.js 24.14+ with Git and tar on PATH. Only the first command downloads data. It verifies pinned npm archive SHA-512 digests and SHA-256 digests of files from pinned GitHub commits.

```sh
node scripts/qa/feats/leak/reproduce.mjs --fetch
node scripts/qa/feats/leak/reproduce.mjs
node scripts/qa/feats/leak/reproduce.mjs --http
```

The runner uses a private home under `target/feats/leak-lab`. It unpacks both npm releases and the same dependency, `ms@2.1.2`, without running installation scripts. It runs the unmodified [4.3.0 test file](https://github.com/debug-js/debug/blob/3f56313c1e4a0d59c1054fb9b10026b6903bfba7/test.js) using Node's built-in `describe` and `it`. This includes the new test for re-enabling existing loggers. All 14 behavior tests passed across all variants. The upstream suite contains no retention assertion.

The default mode also reconstructs the runtime sources from the [parent commit](https://github.com/debug-js/debug/commit/49075c305b73c42d851330d0a0cf08083e4ce417) and its immediate child. Only `src/common.js` differs. The runner verifies the other package files against their shared Git blob IDs. HTTP mode tests both published releases with the same handler on `127.0.0.1`, checking the response body on every request.

## Observations

On Windows x64, Node 26.15.0, Fast Anything 4.0.0-alpha.1, we ran each mode twice. Each invocation of `node dist/cli.js leaks` started two fresh processes per variant. Each process warmed up for 500 operations and ran ten more batches of 500, with forced garbage collection between batches. The [observations](results.json) include all checkpoint changes since warmup.

| Workload | Version        | V4 verdict in all four processes | Mean final change | Fitted bytes per operation |
| -------- | -------------- | -------------------------------- | ----------------: | -------------------------: |
| Function | 4.2.0          | growth                           |      +1,414,210 B |                      282.8 |
| Function | 4.3.0          | stable                           |         +64,496 B |                       13.7 |
| Function | Parent 49075c3 | growth                           |      +1,413,830 B |                      282.8 |
| Function | Fix 2b49ba5    | stable                           |         +64,742 B |                       13.7 |
| HTTP     | 4.2.0          | growth                           |      +1,514,620 B |                      286.5 |
| HTTP     | 4.3.0          | stable                           |        +167,826 B |                       19.0 |

V4 measured live Node heap plus external memory after garbage collection. It sampled [`createDebug` at line 64](https://github.com/debug-js/debug/blob/80ef62a3af4df95250d77d64edfc3d0e1667e7e8/src/common.js#L64) on the older release. The retaining reference at line 129 comes from source inspection. The package itself was the project root, so its source was available for attribution.

The slope is the median of pairwise slopes per process, averaged across processes. The final change is the last reading minus the warmup reading. The fixed HTTP server showed a larger initial rise, then leveled off enough for each fitted total trend to stay below the 128 KiB detection floor. A stable verdict applies only to these operations and this duration. It leaves smaller or slower leaks unresolved.

A separate `WeakRef` check in the repeat run observed 500 of 500 loggers still reachable on 4.2.0 and zero on 4.3.0 after four event-loop turns with forced collections. The parent and fix had the same respective counts. Garbage collection timing varies by runtime. This observation supplements the V4 checks and does not determine the verdict.
