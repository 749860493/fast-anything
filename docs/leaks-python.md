# How Python memory checks work

The probe uses Python’s standard library. Run it on a trusted workload in an isolated test environment. Loading the module runs its initialization code, and every repetition can repeat application side effects.

## Repeating a function

Choose a module-level function in a project `.py` file. The probe imports the file once with the project root on `sys.path`. It passes positional arguments, decodes a fresh copy for every call and awaits coroutine results on a shared event loop.

- Supply 1–16 distinct JSON argument arrays with up to 32 arguments each and 128 KiB in total. Each iteration calls every row in order. A batch can include up to 1,000 calls.
- Use ordinary JSON-compatible return values, including `None`. The probe rejects tuples, non-string dictionary keys, non-finite floats, cycles and custom objects. Limits are 1 MiB of UTF-8 JSON, 100,000 values including keys and 64 levels of nesting.
- The probe compares a SHA-256 digest of each return value to the first result for the same input. It sorts dictionary keys before hashing. A mismatch stops the run, including during warm-up. The check covers return values only. A function returning `None` can still mutate its arguments differently on each call.
- One warm-up batch establishes checkpoint zero. Ten further batches each produce a checkpoint. The process exits immediately after the final response, so pending timers and normal interpreter shutdown hooks may never run.

## Measuring a service

The probe runs the original script or `-m` module through `runpy` with the project working directory, arguments and corresponding import path. A daemon thread responds to one checkpoint request at a time. Send requests between batches after outstanding work finishes. The probe cannot determine when background tasks are idle. It observes one interpreter, so a separate worker process or a development server’s reloader can obscure growth.

## Interpreting the results

After garbage collection, `bytes` measures currently live allocations tracked by `tracemalloc`. Function tracing starts just before warm-up. Service tracing starts before the entry point runs. Native extensions, memory maps and other allocations outside Python’s tracing APIs may be invisible. RSS is separate and can include those allocations, Python’s retained arenas and tracing overhead. Where available, the probe reads current resident pages on Linux or the current working set on Windows. Otherwise RSS is `null`.

The final checkpoint ranks up to eight allocation lines by positive growth in live bytes since the first checkpoint. Paths refer to actual files under the project root and exclude the probe, `.venv` and `node_modules`. An allocation line shows where memory was allocated. Finding the reference that keeps an object alive may require inspecting other code. A growing cache can appear here, and a rising heap can have no matching project lines.

The probe stops if tracing is reset or collected heap growth exceeds 256 MiB at a checkpoint or between function calls. A separate guard uses the same allowance during function warm-up. These checks cannot prevent sudden large allocations or bound native memory. Keep external process limits in place.

Only counts, relative allocation sites and short failure codes leave the probe through its response files. Function output, arguments, digests and exception text stay out of those responses.

After building Fast Anything, run `node --test tests/v4-leaks-python.test.mjs` with Python 3.9 or newer available as `python` or `python3`.
