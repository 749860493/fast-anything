// fast-anything: effects. While a target function runs, what it asks of the outside world (see outside.cjs)
// is recorded, or answered from a recording. The clock and randomness are not part of it: they are the
// pinned world (pin.cjs) and the same on both sides, so there is nothing to record.
//
// Two kinds of context:
//  - a recording (capture): a list to fill with what the call asked of a database, a server or a file;
//  - a closed world (the harness): the recorded answers of one case, handed out by kind and key, each once.
//    What has no recorded answer and would change or reach something real is refused and written down.
//
// The environment is not hooked (a Proxy over process.env is too invasive). The capture probe reads the
// names a target's own source mentions (`process.env.NAME`) before each recorded call and stores them as
// `env` effects; a replay sets those variables for the duration of the call (applyEnv). Reads made by helpers
// the target calls, or with a computed name, are not recorded, and the probe says so in its notes.
"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const wire = require("./wire.cjs");

const als = new AsyncLocalStorage();

/** The context for code that runs outside any call (the loading of a module); set by closeWorld(). */
let idle = null;

/** The active context (recording or closed world), or undefined outside a target call (and outside a harness). */
function context() {
  return als.getStore() || idle || undefined;
}

function enc(value) {
  return wire.encode(value);
}

/** A context that records. Nested inside another recording, whatever it records is also the outer call's. */
function newRecording() {
  const parent = als.getStore();
  const outer = parent && !parent.closed ? parent : null;
  return { closed: false, replay: null, entries: [], parent: outer, pending: outer ? outer.pending : [], failed: null, touched: null };
}

/**
 * A closed world for one call. `mode`: "pure" (nothing is answered from a recording) or "stubbed" (the
 * recorded answers in `list`, each handed out once to the next question of the same kind and key).
 */
function newWorld(mode, list) {
  const all = Array.isArray(list) ? list : [];
  const stubbed = mode === "stubbed";
  const queue = [];
  if (stubbed) all.forEach((effect, index) => effect && effect.kind !== "env" && queue.push({ effect, index, used: false }));
  return {
    closed: true,
    replay: { stubbed, queue },
    env: stubbed ? all.filter((e) => e && e.kind === "env") : [],
    refused: [],
    entries: [],
    parent: null,
    pending: [],
    failed: null,
  };
}

/** Starts the closed world for everything outside a call (the harness, from its first line). */
function closeWorld() {
  idle = newWorld("pure", []);
  idle.idle = true;
  return idle;
}

/** Sets the recorded environment variables of a replay; returns a function that puts the old values back. */
function applyEnv(ctx) {
  const saved = [];
  for (const e of ctx.env || []) {
    const name = e.request && typeof e.request.name === "string" ? e.request.name : e.key;
    let value;
    try {
      value = wire.decode(e.response);
    } catch {
      continue;
    }
    saved.push([name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : undefined]);
    if (value === undefined || value === null) delete process.env[name];
    else process.env[name] = String(value);
  }
  return () => {
    for (const [name, old] of saved.reverse()) {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    }
  };
}

/** Notes that the call (and every recording around it) reached outside in a way that is not recorded. */
function touch(ctx, kind) {
  for (let c = ctx; c; c = c.parent) if (!c.touched) c.touched = kind;
}

/** Runs `fn` inside `ctx`. */
function run(ctx, fn) {
  return als.run(ctx, fn);
}

/** Whether a recorded answer of this kind and key is still unused (nothing is taken). */
function has(ctx, kind, key) {
  return ctx.replay.queue.some((q) => !q.used && q.effect.kind === kind && q.effect.key === key);
}

const LOOPBACK_PORT = /^(https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\]|0\.0\.0\.0)):\d+/i;

/** A key, or an address, with the port of a loopback address left out: a server of the program itself gets a new port every run. */
function looseKey(text) {
  return String(text).replace(/(\s)(https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\]|0\.0\.0\.0)):\d+/i, "$1$2:*").replace(LOOPBACK_PORT, "$1:*");
}

/**
 * What a question was asked with, from its request in wire form: the values of an SQL statement, the method,
 * address and body of an HTTP request. Null when there is nothing to tell two questions of one key apart (a file).
 */
function sigOf(kind, request) {
  if (!request || typeof request !== "object") return null;
  if (kind === "sql") return Array.isArray(request.params) ? JSON.stringify(request.params) : "[]";
  if (kind === "http") return JSON.stringify([request.method === undefined ? null : request.method, request.url === undefined ? null : looseKey(request.url), request.body === undefined ? null : request.body]);
  return null;
}

/**
 * The next unused recorded answer for a question (not the next one in the list: a call may ask in another order
 * than the one recorded). It is marked used. The best answer wins: one with the same key and the same values,
 * then one with the same key but other values (the answer is given, and `inexact` says it was not recorded for
 * these values), and for an address on this machine the port does not count. `{found: false}` when there is none.
 */
function take(ctx, kind, key, request) {
  let want = null;
  try {
    want = request === undefined ? null : sigOf(kind, enc(request));
  } catch {
    want = null;
  }
  const loose = kind === "http" ? looseKey(key) : null;
  let best = null;
  let bestScore = 0;
  for (const q of ctx.replay.queue) {
    if (q.used || q.effect.kind !== kind) continue;
    let score;
    if (q.effect.key === key) score = 2;
    else if (loose !== null && looseKey(q.effect.key) === loose) score = 1;
    else continue;
    const recorded = sigOf(kind, q.effect.request);
    const same = want === null || recorded === null || recorded === want;
    const rank = score * 2 + (same ? 1 : 0);
    if (rank > bestScore) {
      best = { slot: q, same };
      bestScore = rank;
    }
  }
  if (!best) return { found: false };
  try {
    const response = wire.decode(best.slot.effect.response);
    best.slot.used = true;
    return { found: true, response, request: best.slot.effect.request, inexact: !best.same };
  } catch {
    return { found: false };
  }
}

/** Notes that a recorded answer was given for other values than it was recorded for: the call is not judged by it (`effects_ok: false`). */
function mismatch(ctx, kind, key) {
  refuse(ctx, kind, `${key} (other values than recorded)`);
}

let reporter = null;

/** Sets a function told of every refusal (a worker thread passes them to the harness this way, see workers.cjs). */
function setReporter(fn) {
  reporter = fn;
}

/** Writes down a refusal (`kind key`): the call asked for something no recording answers. */
function refuse(ctx, kind, key) {
  const line = `${kind} ${String(key).replace(/\s+/g, " ").trim()}`;
  if (!ctx.refused.includes(line)) ctx.refused.push(line);
  ctx.refusedAny = true;
  if (reporter) reporter(line);
}

/** Adds refusals that happened in other threads (worker threads the code started) to the call, or to the idle account when `ctx` is not given. */
function absorb(lines, ctx) {
  const target = ctx || idle;
  if (!target || lines.length === 0) return;
  for (const line of lines) {
    if (!target.refused.includes(line)) target.refused.push(line);
  }
  target.refusedAny = true;
}

/** What was refused outside any call (while a module loaded) since the last time; starts the account again. */
function takeIdle() {
  if (!idle) return { effects_ok: true };
  const out = outcome(idle);
  idle.refused = [];
  idle.refusedAny = false;
  return out;
}

/** The harness's reply fields for a closed-world call. */
function outcome(ctx) {
  const out = { effects_ok: !ctx.refusedAny };
  if (ctx.refused.length) out.refused = ctx.refused.slice(0, 5);
  if (ctx.replay.stubbed) {
    const unused = ctx.replay.queue.filter((q) => !q.used).map((q) => q.index);
    if (unused.length) out.effects_unused = unused;
  }
  return out;
}

/** Opens an entry for a question in `ctx` and every recording around it; filled in by fill(). */
function reserve(ctx, kind, key, request) {
  const entry = { kind, key, request: undefined, response: undefined, done: false, dropped: false };
  try {
    entry.request = request === undefined ? undefined : enc(request);
  } catch {
    ctx.failed = "a question to the outside world was too big to record";
  }
  for (let c = ctx; c; c = c.parent) c.entries.push(entry);
  return entry;
}

/** Stores the answer (a value, or a promise of one) for an entry. */
function fill(ctx, entry, value) {
  const store = (v) => {
    try {
      entry.response = enc(v);
      entry.done = true;
    } catch {
      entry.dropped = true;
      ctx.failed = "an answer from the outside world was too big to record";
    }
  };
  if (value !== null && typeof value === "object" && typeof value.then === "function") {
    ctx.pending.push(
      value.then(store, () => {
        entry.dropped = true;
      }),
    );
  } else store(value);
}

/** Forgets an entry (the call failed, so there was no answer). */
function drop(_ctx, entry) {
  entry.dropped = true;
}

/** The complete entries of a recording, as fa_core::capture::Effect values. */
function effectsOf(ctx) {
  return ctx.entries
    .filter((e) => e.done && !e.dropped)
    .map((e) => ({ kind: e.kind, key: e.key, request: e.request === undefined ? null : e.request, response: e.response }));
}

module.exports = {
  context,
  newRecording,
  newWorld,
  closeWorld,
  takeIdle,
  applyEnv,
  touch,
  run,
  has,
  take,
  mismatch,
  setReporter,
  absorb,
  looseKey,
  refuse,
  outcome,
  reserve,
  fill,
  drop,
  effectsOf,
};
