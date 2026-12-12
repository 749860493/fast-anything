// fast-anything: loaded with `--require` into every worker thread the code under test starts (see workers.cjs).
// It closes the outside world of the new thread and pins its clock and random numbers before any of the project's
// code runs in it. It does nothing in the main thread and in a worker nobody asked it for.
"use strict";

const wt = require("node:worker_threads");

if (!wt.isMainThread) {
  try {
    const workers = require("./workers.cjs");
    const info = wt.getEnvironmentData(workers.KEY);
    if (info && info.board) workers.enter(info);
  } catch (error) {
    // a thread that cannot be closed must not run on as if it were: say so, and let it end
    process.stderr.write(`fast-anything harness: a worker thread could not be closed: ${error && error.message}\n`);
    process.exit(1);
  }
}
