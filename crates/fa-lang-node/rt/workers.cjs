// fast-anything: worker threads that the code under test starts.
//
// The harness closes the outside world and pins the clock and the dice for the thread the code runs in. A worker
// the code starts is a new thread with a world of its own, so without this file it would be open: it could write
// files and reach the network, and nobody would be told. Here every `new Worker(...)` the project makes gets the
// same closed outside and the same pinned world (its clock and its random stream start at the pin of the call
// that started it), and what it is refused is reported to the call.
//
// How: the Worker class is replaced by a subclass that adds `workerpreload.cjs` to the worker's `--require`
// list, and hands the thread what it needs through node's environment data (the root, the pin, a block of shared
// memory). The preload closes and pins the new thread before any of the project's code runs in it. A refusal in
// the worker is written into the shared block; the harness reads it when the call is over.
//
// Limits: a worker that is still running when a call ends can refuse something later; that refusal is counted
// in whichever call is running then (the one that asked the harness to wait for it, usually). Code in a worker
// is closed the way code in the main thread is, but recorded answers are never given to a worker: in
// `stubbed` mode too, everything a worker reaches outside is refused. Worker threads are not told apart
// from the call's other work for the clock: each one has its own virtual clock that starts at the pin.
"use strict";

const wt = require("node:worker_threads");
const path = require("node:path");

/** The key under which the world is handed to every worker thread (node's environment data). */
const KEY = "fast-anything.world";
const SLOTS = 5;
const SLOT_BYTES = 256;
const HEADER_BYTES = 8;

/** A block of shared memory the worker threads write the lines they were refused into, and the harness reads. */
function makeBoard() {
  return new SharedArrayBuffer(HEADER_BYTES + SLOTS * SLOT_BYTES);
}

/** Writes one refused line (`kind key`) into the block: the first five are kept, the rest only counted. */
function writeRefusal(board, line) {
  const head = new Int32Array(board, 0, 2);
  const n = Atomics.add(head, 0, 1);
  if (n >= SLOTS) return;
  const at = HEADER_BYTES + n * SLOT_BYTES;
  const bytes = Buffer.from(String(line), "utf8").subarray(0, SLOT_BYTES - 4);
  new Uint8Array(board, at + 4, bytes.length).set(bytes);
  Atomics.store(new Int32Array(board, at, 1), 0, bytes.length);
}

/** What the worker threads were refused since the last time (at most five lines, and how many there were in all); empties the block. */
function takeRefusals(board) {
  const head = new Int32Array(board, 0, 2);
  const count = Atomics.exchange(head, 0, 0);
  const lines = [];
  for (let i = 0; i < Math.min(count, SLOTS); i++) {
    const at = HEADER_BYTES + i * SLOT_BYTES;
    const length = Atomics.exchange(new Int32Array(board, at, 1), 0, 0);
    if (length > 0) lines.push(Buffer.from(new Uint8Array(board, at + 4, length)).toString("utf8"));
  }
  return { lines, count };
}

/**
 * Replaces `worker_threads.Worker` in this thread with a subclass whose threads are closed and pinned. `options`:
 * `{ root, board }`; the pin of the moment is given with `setPin`.
 */
function install(options) {
  const Real = wt.Worker;
  if (Real.__faClosed) return;
  const pin = require("./pin.cjs");
  const preload = path.join(__dirname, "workerpreload.cjs");
  const state = { root: options.root, board: options.board, pin: pin.normalizePin(null) };
  class ClosedWorker extends Real {
    constructor(file, workerOptions) {
      const given = workerOptions !== null && typeof workerOptions === "object" ? { ...workerOptions } : {};
      const execArgv = Array.isArray(given.execArgv) ? given.execArgv : process.execArgv;
      given.execArgv = [...execArgv, "--require", preload];
      wt.setEnvironmentData(KEY, { root: state.root, board: state.board, pin: state.pin });
      super(file, given);
      pin.trackWorker(this);
    }
  }
  Object.defineProperty(ClosedWorker, "name", { value: "Worker", configurable: true });
  ClosedWorker.__faClosed = true;
  ClosedWorker.__faState = state;
  wt.Worker = ClosedWorker;
  try {
    require("node:module").syncBuiltinESMExports();
  } catch {
    // an older node: named imports keep the class they were given when they were made
  }
}

/** The pin the workers started from now on live in: the one of the call that is running. */
function setPin(pinValue) {
  const state = wt.Worker.__faState;
  if (state) state.pin = pinValue;
}

/** Closes and pins this thread, which the project started as a worker. Called by `workerpreload.cjs`. */
function enter(info) {
  const pin = require("./pin.cjs");
  const effects = require("./effects.cjs");
  const outside = require("./outside.cjs");
  const sandbox = require("./sandbox.cjs");
  const wrap = require("./wrap.cjs");
  sandbox.guardChannel();
  effects.closeWorld();
  effects.setReporter((line) => writeRefusal(info.board, line));
  const cfg = { root: info.root, exclude: [], mode: "none", targets: [], timing: false };
  const rewriter = wrap.makeRewriter(cfg);
  wrap.installRewriter(rewriter, cfg, {
    loading: (delta) => outside.loading(delta),
    onLoaded: (url) => outside.moduleImported(url),
  });
  outside.configure(null, effects);
  outside.guardExtensions();
  const displayPath = (f) => rewriter.project.rel(path.resolve(f)) || wrap.posix(path.resolve(f));
  outside.patchBuiltins({ files: true, displayPath });
  outside.installLoadPatching();
  outside.close(displayPath, info.root);
  install({ root: info.root, board: info.board });
  setPin(info.pin);
  // this thread lives as long as the project wants it: its timers are its own, and it is one long operation
  pin.install(info.pin, undefined, { hopMs: 1 });
  pin.begin(pin.normalizePin(info.pin), "load");
}

module.exports = { KEY, makeBoard, writeRefusal, takeRefusals, install, setPin, enter };
