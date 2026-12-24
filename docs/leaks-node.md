# How Node memory checks work

The Node probe measures what remains after a batch of work. Use it with a trusted project in an isolated test environment. Running a function executes the module’s initialization code, and repeating a request or call repeats its side effects.

## Repeating a function

The probe imports an exported function once from the project directory. It supports ES modules, CommonJS and TypeScript that Node can load directly. The function must be callable without a receiver. Imports that depend on a bundler or a separate TypeScript transform may fail.

A batch runs each input in order for the requested number of iterations. Each invocation gets a fresh clone of its arguments. The probe awaits promises and compares the SHA-256 digest of each return value with the first result for the same input. A mismatch stops the run, including a change during warm-up. Only the return value is checked. A function that mutates its arguments and returns nothing can pass even if the mutations differ.

- Supply 1–16 distinct JSON argument arrays, up to 32 arguments each and 128 KiB in total. A batch has at most 1,000 calls.
- Use plain JSON return values or `undefined`. Output is limited to 1 MiB, 100,000 values and 64 levels of nesting. Property order matters. Unsupported values such as maps, cyclic objects and non-finite numbers fail the check.
- Checkpoint zero follows one warm-up batch. Ten more batches each produce a checkpoint. The process finishes after the last checkpoint even if the application has pending timers.

## Measuring a service

The service runs with the probe preloaded. The coordinator requests one checkpoint at a time between batches. The probe uses an unreferenced timer and ignores duplicate sequence numbers. Let the server finish outstanding work before each request. Background tasks can still change the measurements. Worker threads and child processes have separate heaps.

## Reading the measurements

At each checkpoint the probe gives the event loop time to run and forces garbage collection twice. The reported byte count adds Node’s `heapUsed` and `external`. This includes Buffer backing stores, so adding `arrayBuffers` again would double-count them. RSS is a separate process-wide measurement that can also reflect native memory, workers and allocator behavior. Growth above 256 MiB from the baseline after collection stops the probe. This guard cannot prevent a sudden large allocation or replace process limits.

The probe uses a local inspector session without opening a listening port or writing a heap dump. It compares sampled live JavaScript allocations after warm-up with those at the end. The final checkpoint lists up to eight project locations with the largest positive changes. A line identifies a sampled function frame, often its declaration. Internal frames can be charged to their closest project caller. The probe excludes files outside the project, dependencies under `node_modules` and its own code.

Sampling can miss small allocations and external memory. An empty list of locations can coexist with growing memory. A location can also represent an intentional cache. Check whether growth continues across batches and investigate what keeps the objects reachable. The probe reports byte counts and relative source locations without including argument values, return values, digests or exception messages.

After building Fast Anything, run `node --test tests/v4-leaks-node.test.mjs` to exercise the probe in real Node subprocesses.
