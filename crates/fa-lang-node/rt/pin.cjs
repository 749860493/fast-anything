// fast-anything: the pinned world (fa_core::protocol::Pin).
//
// In a harness the clock and randomness are the same on both sides, so neither is ever recorded:
//  - one virtual clock answers Date, performance, process.hrtime / uptime, Intl and Temporal; it moves only
//    when the code waits (a timer), never by itself;
//  - timers run on that clock: a pending timer fires on its own macrotask, in the order of its virtual due
//    time (ties in creation order), and the clock is moved to its due time just before it fires. Nothing
//    really waits. setImmediate, queueMicrotask and process.nextTick stay real;
//  - every random source (Math.random, node:crypto, the web crypto object) is one deterministic stream
//    derived from the seed, started again at each call.
// The probe uses only the randomness part (spec.seed). Everything here is installed once and stays;
// `begin` / `end` / `restart` move the world to a pin. The harness's own timing uses `real`, taken
// before anything is patched.
//
// What a timer waits for. Virtual time moves only when nothing real can still complete: the file, zlib and
// crypto work the code started (and the worker threads it started and has not heard from) are counted as they
// are made (see `track`), and the next timer fires only when none is left. So a real read always wins a race
// against a virtual timeout, however slow the machine is. A last-resort guard (MAX_REAL_WAIT_MS without any
// change) keeps a stuck operation from stopping time for ever.
//
// Which timers live on. A timer made while a call or a bench run is going belongs to it and is cancelled when it
// ends (a leftover timer never fires inside a later call). A timer made while a module loads is the module's:
// it stays, and at the start of each operation it is armed again from the pin, so what it does depends only on
// the calls made, never on how long anything really took.
//
// Not pinned (the report to the architect and brief_notes say the same): the time and random numbers of
// native code that does not go through these functions, performance.eventLoopUtilization(), performance.nodeTiming
// and observers of real performance entries, the time of day that child processes and databases (SQL now())
// see, timestamps that files and sockets carry (stat, mtime), and `Atomics.wait` timeouts.
"use strict";

const nodeModule = require("node:module");
const util = require("node:util");
const { AsyncResource } = require("node:async_hooks");

const RealDate = globalThis.Date;
const perf = globalThis.performance;

/** The real functions, taken when this file is first loaded and never replaced. */
const real = Object.freeze({
  Date: RealDate,
  dateNow: RealDate.now.bind(RealDate),
  random: Math.random,
  perfNow: perf && typeof perf.now === "function" ? perf.now.bind(perf) : () => 0,
  hrtime: process.hrtime,
  hrtimeBigint: process.hrtime.bigint,
  uptime: process.uptime,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setImmediate: globalThis.setImmediate,
  clearImmediate: globalThis.clearImmediate,
});

/** The world a harness lives in when its hello carries no pin (the same numbers as fa_core). The seed is a BigInt: it is a u64. */
const DEFAULT_PIN = Object.freeze({ clock_ms: 1700000000000, seed: 0n });
const BASE_MS = 100; // performance.now() at the pinned instant
const HR_BASE_NS = 1e12; // process.hrtime.bigint() at performance.now() === 0
const MAX_DELAY = 2147483647;
const MAX_REAL_WAIT_MS = 10000; // the longest a timer waits for real work that never seems to end

const world = {
  pin: DEFAULT_PIN,
  clock: DEFAULT_PIN.clock_ms,
  originMs: DEFAULT_PIN.clock_ms - BASE_MS,
  stream: null,
  seed: null,
  busy: 0,
  op: null, // the operation being served: { kind, live } (see begin)
  kept: new Set(), // timers made while a module loaded: they stay, and are armed again from each operation's pin
  hop: (fn) => real.setImmediate(fn), // how the pump takes its next turn (a real timer in a worker the project started)
};

/**
 * The seed as an exact unsigned 64-bit integer. It may arrive as a number (exact up to 2^53), a BigInt or a
 * decimal string (what the harness makes of a seed above 2^53, see harness.mjs). Anything else is 0.
 */
function toSeed(value) {
  try {
    if (typeof value === "bigint") return BigInt.asUintN(64, value);
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return BigInt.asUintN(64, BigInt(value.trim()));
    const n = Number(value);
    if (value === undefined || value === null || !Number.isFinite(n)) return 0n;
    return BigInt.asUintN(64, BigInt(Math.max(0, Math.floor(n))));
  } catch {
    return 0n;
  }
}

/** A pin from whatever came over the wire: missing parts take the default. */
function normalizePin(pin) {
  const p = pin && typeof pin === "object" ? pin : {};
  const clock = Number(p.clock_ms);
  return {
    clock_ms: p.clock_ms === undefined || p.clock_ms === null || !Number.isFinite(clock) ? DEFAULT_PIN.clock_ms : Math.floor(clock),
    seed: toSeed(p.seed),
  };
}

// ------------------------------------------------------------------ randomness

const MASK64 = (1n << 64n) - 1n;

/** The four 32-bit words of the generator state, from a 64-bit seed (splitmix64). */
function seedWords(seed) {
  let s = BigInt.asUintN(64, BigInt(seed));
  const out = [];
  for (let i = 0; i < 2; i++) {
    s = (s + 0x9e3779b97f4a7c15n) & MASK64;
    let z = s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    z ^= z >> 31n;
    out.push(Number(z >> 32n), Number(z & 0xffffffffn));
  }
  return out;
}

/**
 * One deterministic stream (sfc32 seeded through splitmix64). `reset()` starts it again from the seed.
 * `seed` is a number or a BigInt.
 */
function makeStream(seed) {
  let [a, b, c, d] = seedWords(seed);
  const next32 = () => {
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return t >>> 0;
  };
  for (let i = 0; i < 15; i++) next32();
  const start = [a, b, c, d];
  return {
    next32,
    /** A double in [0, 1) with 53 random bits. */
    double() {
      const hi = next32() >>> 5;
      const lo = next32() >>> 6;
      return (hi * 67108864 + lo) / 9007199254740992;
    },
    /** Fills a Uint8Array. */
    fill(bytes) {
      let i = 0;
      const n = bytes.length;
      while (i < n) {
        const w = next32();
        for (let k = 0; k < 4 && i < n; k++, i++) bytes[i] = (w >>> (8 * k)) & 0xff;
      }
      return bytes;
    },
    reset() {
      [a, b, c, d] = start;
    },
  };
}

/** A seed for a process or thread that has its own stream: the root's seed mixed with a text (FNV-1a, 64 bit). */
function deriveSeed(seed, text) {
  let h = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(String(text), "utf8")) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & MASK64;
  }
  return BigInt.asUintN(64, BigInt(seed) ^ h);
}

const fail = (Type, code, message) => Object.assign(new Type(message), { code });
const describe = (v) => (v === null || v === undefined ? String(v) : typeof v === "function" ? `function ${v.name}` : `type ${typeof v} (${util.inspect(v)})`);

function toBytes(view) {
  return ArrayBuffer.isView(view) ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength) : new Uint8Array(view);
}

let randomInstalled = false;

/** Replaces every random source with the current stream (`world.stream`). Idempotent. */
function installRandomnessHooks() {
  if (randomInstalled) return;
  randomInstalled = true;
  const stream = () => world.stream;
  Math.random = function random() {
    return stream().double();
  };
  const crypto = require("node:crypto");
  const set = (obj, name, fn) => {
    if (!obj) return;
    try {
      Object.defineProperty(obj, name, { value: fn, configurable: true, writable: true, enumerable: true });
    } catch {
      // a source that cannot be replaced stays real
    }
  };
  const name = (fn, text) => {
    Object.defineProperty(fn, "name", { value: text, configurable: true });
    return fn;
  };

  const realRandomBytes = crypto.randomBytes;
  set(crypto, "randomBytes", name(function randomBytes(size, callback) {
    if (callback !== undefined && typeof callback !== "function") return realRandomBytes(size, callback); // throws like node
    const buf = realRandomBytes(size); // validates the size the way node does
    stream().fill(buf);
    if (callback === undefined) return buf;
    real.setImmediate(callback, null, buf);
    return undefined;
  }, "randomBytes"));
  // the old names of the same function (deprecated, but they still work and draw from the real source)
  for (const alias of ["pseudoRandomBytes", "rng", "prng"]) {
    if (Object.prototype.hasOwnProperty.call(crypto, alias) || typeof crypto[alias] === "function") set(crypto, alias, crypto.randomBytes);
  }

  const realFillSync = crypto.randomFillSync;
  const region = (buf, offset, size) => {
    const bytes = toBytes(buf);
    const unit = ArrayBuffer.isView(buf) && !(buf instanceof DataView) ? buf.BYTES_PER_ELEMENT : 1;
    const from = (offset === undefined ? 0 : offset) * unit;
    const count = size === undefined ? bytes.length - from : size * unit;
    return bytes.subarray(from, from + count);
  };
  set(crypto, "randomFillSync", name(function randomFillSync(buf, offset, size) {
    const out = realFillSync(buf, offset, size); // validates and fills with the real source first
    stream().fill(region(buf, offset, size));
    return out;
  }, "randomFillSync"));
  set(crypto, "randomFill", name(function randomFill(buf, ...rest) {
    const callback = rest[rest.length - 1];
    if (typeof callback !== "function") throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "callback" argument must be of type function. Received ${describe(callback)}`);
    const [offset, size] = rest.slice(0, -1).map((v) => (typeof v === "function" ? undefined : v));
    realFillSync(buf, offset, size);
    stream().fill(region(buf, offset, size));
    real.setImmediate(callback, null, buf);
  }, "randomFill"));

  set(crypto, "randomInt", name(function randomInt(min, max, callback) {
    if (max === undefined || typeof max === "function") {
      callback = max;
      max = min;
      min = 0;
    }
    if (callback !== undefined && typeof callback !== "function") throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "callback" argument must be of type function. Received ${describe(callback)}`);
    if (!Number.isSafeInteger(min)) throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "min" argument must be a safe integer. Received ${describe(min)}`);
    if (!Number.isSafeInteger(max)) throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "max" argument must be a safe integer. Received ${describe(max)}`);
    if (max <= min) throw fail(RangeError, "ERR_OUT_OF_RANGE", `The value of "max" is out of range. It must be greater than the value of "min" (${min}). Received ${max}`);
    const range = max - min;
    if (!(range <= 2 ** 48)) throw fail(RangeError, "ERR_OUT_OF_RANGE", `The value of "max - min" is out of range. It must be <= ${2 ** 48}. Received ${range}`);
    const value = min + Math.floor(stream().double() * range);
    if (callback === undefined) return value;
    real.setImmediate(callback, null, value);
    return undefined;
  }, "randomInt"));

  const uuid = () => {
    const bytes = stream().fill(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Buffer.from(bytes).toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  const randomUUID = name(function randomUUID(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "options" argument must be of type object. Received ${describe(options)}`);
    return uuid();
  }, "randomUUID");
  set(crypto, "randomUUID", randomUUID);

  const webcrypto = crypto.webcrypto;
  const proto = webcrypto ? Object.getPrototypeOf(webcrypto) : null;
  if (proto && typeof proto.getRandomValues === "function") {
    const realGet = proto.getRandomValues;
    set(proto, "getRandomValues", name(function getRandomValues(typedArray) {
      const out = realGet.call(this, typedArray); // brand, type and size checks are node's own
      stream().fill(toBytes(typedArray));
      return out;
    }, "getRandomValues"));
    if (typeof proto.randomUUID === "function") set(proto, "randomUUID", name(function randomUUID2() {
      return uuid();
    }, "randomUUID"));
  }
  if (typeof crypto.getRandomValues === "function" && webcrypto) {
    set(crypto, "getRandomValues", name(function getRandomValues(typedArray) {
      return webcrypto.getRandomValues(typedArray);
    }, "getRandomValues"));
  }
  try {
    nodeModule.syncBuiltinESMExports();
  } catch {
    // older Node: named imports of node:crypto keep the live functions
  }
}

// ------------------------------------------------------------------ the clock

const kState = Symbol("fast-anything.timer");
let clockInstalled = false;

const now = () => Math.floor(world.clock);
const monoMs = () => world.clock - world.originMs;

function installClockHooks() {
  if (clockInstalled) return;
  clockInstalled = true;

  class PinnedDate extends RealDate {
    constructor(a, b, c, d, e, f, g) {
      switch (arguments.length) {
        case 0:
          super(now());
          break;
        case 1:
          super(a);
          break;
        case 2:
          super(a, b);
          break;
        case 3:
          super(a, b, c);
          break;
        case 4:
          super(a, b, c, d);
          break;
        case 5:
          super(a, b, c, d, e);
          break;
        case 6:
          super(a, b, c, d, e, f);
          break;
        default:
          super(a, b, c, d, e, f, g);
      }
    }

    static now() {
      return now();
    }

    static [Symbol.hasInstance](value) {
      return Function.prototype[Symbol.hasInstance].call(RealDate, value);
    }
  }
  Object.defineProperty(PinnedDate, "name", { value: "Date", configurable: true });
  Object.defineProperty(PinnedDate, "length", { value: 7, configurable: true });
  // calling Date() without `new` answers the text of the (virtual) present
  const WrappedDate = new Proxy(PinnedDate, {
    apply() {
      return new PinnedDate().toString();
    },
  });
  Object.defineProperty(PinnedDate.prototype, "constructor", { value: WrappedDate, writable: true, configurable: true, enumerable: false });
  globalThis.Date = WrappedDate;

  if (perf) {
    Object.defineProperty(perf, "now", { value: function now() { return monoMs(); }, configurable: true, writable: true, enumerable: true });
    Object.defineProperty(perf, "timeOrigin", { get: () => world.originMs, configurable: true, enumerable: true });
    // marks and measures are stamped with the real clock unless they are given a time: give them the virtual one
    const realMark = perf.mark;
    if (typeof realMark === "function") {
      Object.defineProperty(perf, "mark", {
        configurable: true,
        writable: true,
        enumerable: true,
        value: function mark(name, options) {
          const o = options !== null && typeof options === "object" ? options : {};
          return realMark.call(this, name, { ...o, startTime: o.startTime === undefined ? monoMs() : o.startTime });
        },
      });
    }
    const realMeasure = perf.measure;
    if (typeof realMeasure === "function") {
      Object.defineProperty(perf, "measure", {
        configurable: true,
        writable: true,
        enumerable: true,
        value: function measure(name, startOrOptions, endMark) {
          if (startOrOptions !== null && typeof startOrOptions === "object") {
            const o = { ...startOrOptions };
            if (o.end === undefined && o.duration === undefined) o.end = monoMs();
            return realMeasure.call(this, name, o);
          }
          if (endMark === undefined) {
            const o = { end: monoMs() };
            if (startOrOptions !== undefined) o.start = startOrOptions;
            return realMeasure.call(this, name, o);
          }
          return realMeasure.call(this, name, startOrOptions, endMark);
        },
      });
    }
  }
  // Event.timeStamp is the real time since the process began: it is the virtual one, fixed when first read
  if (typeof Event === "function") {
    const stamped = new WeakMap();
    Object.defineProperty(Event.prototype, "timeStamp", {
      configurable: true,
      enumerable: true,
      get() {
        if (!stamped.has(this)) stamped.set(this, monoMs());
        return stamped.get(this);
      },
    });
  }
  process.hrtime = function hrtime(previous) {
    const ns = Math.round(monoMs() * 1e6) + HR_BASE_NS;
    let sec = Math.floor(ns / 1e9);
    let nsec = ns - sec * 1e9;
    if (previous !== undefined) {
      if (!Array.isArray(previous)) throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "time" argument must be an instance of Array. Received ${describe(previous)}`);
      if (previous.length !== 2) throw fail(RangeError, "ERR_OUT_OF_RANGE", `The value of "time" is out of range. It must be 2. Received ${previous.length}`);
      sec -= previous[0];
      nsec -= previous[1];
      if (nsec < 0) {
        sec -= 1;
        nsec += 1e9;
      }
    }
    return [sec, nsec];
  };
  process.hrtime.bigint = function bigint() {
    return BigInt(Math.round(monoMs() * 1e6) + HR_BASE_NS);
  };
  process.uptime = function uptime() {
    return monoMs() / 1000;
  };

  // Intl.DateTimeFormat().format() with no date asks the engine for the real time: give it the virtual one
  if (typeof Intl === "object" && Intl.DateTimeFormat) {
    const proto = Intl.DateTimeFormat.prototype;
    const formatDesc = Object.getOwnPropertyDescriptor(proto, "format");
    if (formatDesc && typeof formatDesc.get === "function") {
      const bound = new WeakMap();
      Object.defineProperty(proto, "format", {
        configurable: true,
        enumerable: formatDesc.enumerable,
        get() {
          const inner = formatDesc.get.call(this);
          let wrapped = bound.get(inner);
          if (!wrapped) {
            wrapped = function format(date) {
              return inner(date === undefined ? now() : date);
            };
            bound.set(inner, wrapped);
          }
          return wrapped;
        },
      });
    }
    const parts = proto.formatToParts;
    if (typeof parts === "function") {
      Object.defineProperty(proto, "formatToParts", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: function formatToParts(date) {
          return parts.call(this, date === undefined ? now() : date);
        },
      });
    }
  }
  // Temporal.Now (Node 26 has it)
  const T = globalThis.Temporal;
  if (T && T.Now && T.Instant) {
    const realZone = T.Now.timeZoneId;
    const zoneOf = (zone) => (zone === undefined ? (typeof realZone === "function" ? realZone.call(T.Now) : "UTC") : zone);
    const defs = {
      instant: () => T.Instant.fromEpochMilliseconds(now()),
      zonedDateTimeISO: (zone) => T.Instant.fromEpochMilliseconds(now()).toZonedDateTimeISO(zoneOf(zone)),
      plainDateTimeISO: (zone) => T.Instant.fromEpochMilliseconds(now()).toZonedDateTimeISO(zoneOf(zone)).toPlainDateTime(),
      plainDateISO: (zone) => T.Instant.fromEpochMilliseconds(now()).toZonedDateTimeISO(zoneOf(zone)).toPlainDate(),
      plainTimeISO: (zone) => T.Instant.fromEpochMilliseconds(now()).toZonedDateTimeISO(zoneOf(zone)).toPlainTime(),
    };
    for (const [key, fn] of Object.entries(defs)) {
      try {
        Object.defineProperty(T.Now, key, { value: fn, configurable: true, writable: true, enumerable: false });
      } catch {
        // stays real
      }
    }
  }
}

// ------------------------------------------------------------------ timers

let timersInstalled = false;
let heap = [];
const byId = new Map();
let seq = 0;
let nextTimerId = 1;
let queued = 0; // timers waiting to fire
let stale = 0; // entries of the heap that no longer count (cancelled or armed again)
let pumping = false;
let settle = 0; // turns the pump still gives to immediates before it fires a timer
let resettled = 0; // how often a new timer put the pump off since the last timer fired

const before = (x, y) => x.due < y.due || (x.due === y.due && x.seq < y.seq);

function heapPush(entry) {
  heap.push(entry);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!before(heap[i], heap[parent])) break;
    [heap[i], heap[parent]] = [heap[parent], heap[i]];
    i = parent;
  }
}

function heapPop() {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && before(heap[l], heap[m])) m = l;
      if (r < heap.length && before(heap[r], heap[m])) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m], heap[i]];
      i = m;
    }
  }
  return top;
}

const isLive = (entry) => {
  const s = entry.timer[kState];
  return s.queued && s.ver === entry.ver;
};

/** A timer's entry in the heap stopped counting: when most of the heap is such entries, they are dropped at once. */
function noteStale() {
  stale++;
  if (stale > 2048 && stale > heap.length / 2) {
    // a list in order is a heap: no entry has to be moved again
    heap = heap.filter(isLive).sort((x, y) => (before(x, y) ? -1 : 1));
    stale = 0;
  }
}

/** The earliest timer that is still wanted, taken out of the queue. */
function popValid() {
  while (heap.length > 0) {
    const entry = heapPop();
    if (isLive(entry)) return entry;
    if (stale > 0) stale--;
  }
  return null;
}

// ---- real work in flight: virtual time waits for it

const pending = { count: 0, changedAt: 0 };
const pendBegin = () => {
  pending.count++;
  pending.changedAt = real.dateNow();
};
const pendEnd = () => {
  pending.count = Math.max(0, pending.count - 1);
  pending.changedAt = real.dateNow();
};

const isThenable = (v) => v !== null && (typeof v === "object" || typeof v === "function") && typeof v.then === "function";

/**
 * Replaces `owner[name]` with a version that counts the operation as in flight until it is over: until its
 * callback is called, or until the promise it returns settles. Whatever else it does is left alone.
 */
function track(owner, name) {
  const original = owner && owner[name];
  if (typeof original !== "function" || original.__faTracked) return;
  const wrap = (fn) => {
    const wrapped = function (...args) {
      const last = args.length - 1;
      if (last >= 0 && typeof args[last] === "function") {
        const callback = args[last];
        let over = false;
        const done = () => {
          if (!over) {
            over = true;
            pendEnd();
          }
        };
        pendBegin();
        args[last] = function (...results) {
          done();
          return callback.apply(this, results);
        };
        try {
          return fn.apply(this, args);
        } catch (error) {
          done();
          throw error;
        }
      }
      const out = fn.apply(this, args);
      if (isThenable(out)) {
        let over = false;
        const done = () => {
          if (!over) {
            over = true;
            pendEnd();
          }
        };
        pendBegin();
        out.then(done, done);
      }
      return out;
    };
    for (const key of Reflect.ownKeys(fn)) {
      if (key === "length" || key === "name" || key === "prototype" || key === util.promisify.custom) continue;
      try {
        Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(fn, key));
      } catch {
        // a property that cannot be copied stays behind
      }
    }
    Object.defineProperty(wrapped, "name", { value: fn.name, configurable: true });
    Object.defineProperty(wrapped, "length", { value: fn.length, configurable: true });
    wrapped.__faTracked = true;
    return wrapped;
  };
  const wrapped = wrap(original);
  const custom = original[util.promisify.custom];
  if (typeof custom === "function") Object.defineProperty(wrapped, util.promisify.custom, { value: wrap(custom), configurable: true, writable: true, enumerable: false });
  try {
    owner[name] = wrapped;
  } catch {
    // stays untracked
  }
}

/** A worker thread the project started counts as running work until it has said something (see workers.cjs). */
function trackWorker(worker) {
  let waiting = false;
  const begin = () => {
    if (!waiting) {
      waiting = true;
      pendBegin();
    }
  };
  const end = () => {
    if (waiting) {
      waiting = false;
      pendEnd();
    }
  };
  begin();
  worker.on("message", end);
  worker.on("error", end);
  worker.on("exit", end);
  const post = worker.postMessage;
  worker.postMessage = function postMessage(...args) {
    begin();
    return post.apply(this, args);
  };
}

/** The asynchronous work the harness can see: files, zlib, crypto. Called once, with the timers. */
function installPendingTracking() {
  const fs = require("node:fs");
  for (const name of Object.keys(fs)) if (typeof fs[name] === "function" && typeof fs[`${name}Sync`] === "function") track(fs, name);
  if (fs.promises) {
    for (const name of Object.keys(fs.promises)) track(fs.promises, name);
    // a file handle's own methods (read, write, close...) are promises too
    const open = fs.promises.open;
    if (typeof open === "function") {
      const seen = new WeakSet();
      fs.promises.open = Object.defineProperties(function open(...args) {
        const out = open.apply(this, args);
        if (isThenable(out)) {
          out.then((handle) => {
            const proto = handle && Object.getPrototypeOf(handle);
            if (proto && !seen.has(proto)) {
              seen.add(proto);
              for (const key of Object.getOwnPropertyNames(proto)) {
                if (key !== "constructor" && !/^(?:create|readLines|readableWebStream)/.test(key) && typeof Object.getOwnPropertyDescriptor(proto, key).value === "function") track(proto, key);
              }
            }
          }, () => {});
        }
        return out;
      }, { name: { value: "open", configurable: true }, length: { value: open.length, configurable: true } });
    }
  }
  const zlib = require("node:zlib");
  for (const name of Object.keys(zlib)) if (/^(?:deflate|inflate|gzip|gunzip|unzip|brotli|zstd)/.test(name) && !/Sync$/.test(name)) track(zlib, name);
  const crypto = require("node:crypto");
  for (const name of ["pbkdf2", "scrypt", "hkdf", "generateKeyPair", "generateKey", "generatePrime", "checkPrime", "sign", "verify"]) track(crypto, name);
  const subtle = crypto.webcrypto && crypto.webcrypto.subtle;
  const subtleProto = subtle && Object.getPrototypeOf(subtle);
  if (subtleProto) for (const name of ["digest", "encrypt", "decrypt", "sign", "verify", "deriveBits", "deriveKey", "generateKey", "importKey", "exportKey", "wrapKey", "unwrapKey"]) track(subtleProto, name);
}

/**
 * Makes sure the queue is being worked through: only while an operation is running and a timer is waiting. After a
 * timer request the pump lets two turns pass, for nested immediates queued alongside the timer. That holds when the
 * pump was already on its way too (left by the call before, or waiting for real work): otherwise the timer could
 * fire one turn early, before an immediate that real Node always runs first. A program that asks for a timer on
 * every turn cannot put the pump off for ever: after a few times in a row the timers get their turn.
 */
function kick(fromPump) {
  if (world.busy === 0 || queued === 0) return;
  if (!fromPump && resettled < 8) {
    if (pumping) resettled++;
    settle = 2;
  }
  if (pumping) return;
  pumping = true;
  world.hop(pump);
}

function pump() {
  pumping = false;
  if (world.busy === 0 || queued === 0) {
    settle = 0;
    resettled = 0;
    return;
  }
  if (pending.count > 0 && real.dateNow() - pending.changedAt < MAX_REAL_WAIT_MS) {
    // real work is still running: it comes first (a real timer, not a spin of immediates, while it runs)
    pumping = true;
    real.setTimeout(pump, 1);
    return;
  }
  if (settle > 0) {
    settle--;
    pumping = true;
    world.hop(pump);
    return;
  }
  const entry = popValid();
  if (!entry) return;
  resettled = 0;
  const timer = entry.timer;
  const s = timer[kState];
  if (entry.due > world.clock) world.clock = entry.due;
  s.queued = false;
  queued--;
  if (timer._repeat === null) {
    timer._destroyed = true;
    release(timer);
  }
  try {
    timer._onTimeout.apply(timer, timer._timerArgs || []);
  } finally {
    if (timer._repeat !== null && !timer._destroyed && !s.queued) schedule(timer, timer._repeat);
    kick(true);
  }
}

/** A timer that will not fire again no longer needs to be found by number or cancelled with its operation. */
function release(timer) {
  const s = timer[kState];
  if (s.id) byId.delete(s.id);
  if (s.owner) s.owner.live.delete(timer);
  world.kept.delete(timer);
}

function schedule(timer, delay) {
  const s = timer[kState];
  if (s.queued) {
    queued--;
    noteStale();
  }
  s.due = world.clock + delay;
  s.seq = ++seq;
  s.ver++;
  s.queued = true;
  queued++;
  timer._destroyed = false;
  // a timer of a call that is over (kept in a variable, started again with refresh()) belongs to the call that starts it again
  if (!s.owner || (s.owner.ended && s.owner.kind !== "load")) s.owner = world.op;
  if (s.owner) (s.owner.kind === "load" ? world.kept : s.owner.live).add(timer);
  heapPush({ due: s.due, seq: s.seq, ver: s.ver, timer });
  kick();
}

function cancel(timer) {
  const s = timer[kState];
  if (s.queued) {
    s.queued = false;
    s.ver++;
    queued--;
    noteStale();
  }
  timer._destroyed = true;
  release(timer);
}

function coerceDelay(after) {
  after *= 1;
  if (!(after >= 1 && after <= MAX_DELAY)) {
    if (after > MAX_DELAY) {
      process.emitWarning(`${after} does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.`, "TimeoutOverflowWarning");
    }
    after = 1;
  }
  return Math.trunc(after);
}

function checkCallback(callback) {
  if (typeof callback !== "function") throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "callback" argument must be of type function. Received ${describe(callback)}`);
}

class Timeout {
  constructor(callback, after, args, repeat, isRefed) {
    after = coerceDelay(after);
    this._idleTimeout = after;
    this._onTimeout = AsyncResource.bind(callback, "Timeout");
    this._timerArgs = args;
    this._repeat = repeat ? after : null;
    this._destroyed = false;
    Object.defineProperty(this, kState, { value: { due: 0, seq: 0, ver: 0, queued: false, refed: isRefed !== false, id: 0, owner: world.op }, enumerable: false });
  }

  ref() {
    this[kState].refed = true;
    return this;
  }

  unref() {
    this[kState].refed = false;
    return this;
  }

  hasRef() {
    return this[kState].refed;
  }

  refresh() {
    schedule(this, this._idleTimeout);
    return this;
  }

  close() {
    cancel(this);
    return this;
  }

  [Symbol.toPrimitive]() {
    const s = this[kState];
    if (!s.id) s.id = nextTimerId++;
    byId.set(s.id, this);
    return s.id;
  }

  [Symbol.dispose]() {
    cancel(this);
  }
}

function clearTimer(handle, realClear) {
  if (handle instanceof Timeout) return cancel(handle);
  if (typeof handle === "number" || typeof handle === "string") {
    const known = byId.get(Number(handle));
    if (known) cancel(known);
    return undefined;
  }
  if (handle && typeof handle === "object" && realClear) return realClear(handle);
  return undefined;
}

function abortError(signal) {
  return Object.assign(new Error("The operation was aborted", { cause: signal && signal.reason }), { name: "AbortError", code: "ABORT_ERR" });
}

function installTimerHooks() {
  if (timersInstalled) return;
  timersInstalled = true;
  const timers = require("node:timers");
  const timersPromises = require("node:timers/promises");

  const setTimeout = function setTimeout(callback, after, ...args) {
    checkCallback(callback);
    const timer = new Timeout(callback, after, args.length ? args : undefined, false, true);
    schedule(timer, timer._idleTimeout);
    return timer;
  };
  const setInterval = function setInterval(callback, repeat, ...args) {
    checkCallback(callback);
    const timer = new Timeout(callback, repeat, args.length ? args : undefined, true, true);
    schedule(timer, timer._idleTimeout);
    return timer;
  };
  const clearTimeout = function clearTimeout(timer) {
    clearTimer(timer, real.clearTimeout);
  };
  const clearInterval = function clearInterval(timer) {
    clearTimer(timer, real.clearInterval);
  };

  const sleep = function setTimeout(delay, value, options = {}) {
    if (options === null || typeof options !== "object") return Promise.reject(fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "options" argument must be of type object. Received ${describe(options)}`));
    const { signal, ref = true } = options;
    if (signal && signal.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const timer = new Timeout(
        () => {
          if (onAbort) signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        delay,
        undefined,
        false,
        ref !== false,
      );
      schedule(timer, timer._idleTimeout);
      if (signal) {
        onAbort = () => {
          cancel(timer);
          reject(abortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  };
  const every = async function* setInterval(delay, value, options = {}) {
    if (options === null || typeof options !== "object") throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "options" argument must be of type object. Received ${describe(options)}`);
    const { signal, ref = true } = options;
    if (signal && signal.aborted) throw abortError(signal);
    let waiting = null;
    let ticks = 0;
    const timer = new Timeout(
      () => {
        ticks++;
        if (waiting) {
          const wake = waiting;
          waiting = null;
          wake();
        }
      },
      delay,
      undefined,
      true,
      ref !== false,
    );
    schedule(timer, timer._idleTimeout);
    const onAbort = () => {
      cancel(timer);
      if (waiting) {
        const wake = waiting;
        waiting = null;
        wake();
      }
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!(signal && signal.aborted)) {
        if (ticks === 0) await new Promise((resolve) => (waiting = resolve));
        for (; ticks > 0 && !(signal && signal.aborted); ticks--) yield value;
      }
      throw abortError(signal);
    } finally {
      cancel(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  };
  Object.defineProperty(setTimeout, util.promisify.custom, { value: sleep, enumerable: false, configurable: true });
  Object.defineProperty(setInterval, util.promisify.custom, { value: every, enumerable: false, configurable: true });

  const put = (target, values) => {
    for (const [key, value] of Object.entries(values)) {
      try {
        Object.defineProperty(target, key, { value, configurable: true, writable: true, enumerable: true });
      } catch {
        // stays real
      }
    }
  };
  put(globalThis, { setTimeout, setInterval, clearTimeout, clearInterval });
  put(timers, { setTimeout, setInterval, clearTimeout, clearInterval });
  put(timersPromises, { setTimeout: sleep, setInterval: every });
  if (timersPromises.scheduler) put(timersPromises.scheduler, { wait: (delay, options) => sleep(delay, undefined, options) });

  if (typeof AbortSignal === "function" && typeof AbortController === "function") {
    Object.defineProperty(AbortSignal, "timeout", {
      configurable: true,
      writable: true,
      enumerable: true,
      value: function timeout(delay) {
        if (typeof delay !== "number") throw fail(TypeError, "ERR_INVALID_ARG_TYPE", `The "delay" argument must be of type number. Received ${describe(delay)}`);
        const controller = new AbortController();
        const timer = new Timeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), delay, undefined, false, false);
        schedule(timer, timer._idleTimeout);
        return controller.signal;
      },
    });
  }
  try {
    nodeModule.syncBuiltinESMExports();
  } catch {
    // older Node
  }
}

// ------------------------------------------------------------------ the world, by operation

/** Moves the world to its pin: the clock at the instant, the random stream from its beginning. */
function restart() {
  const pin = world.pin;
  world.clock = pin.clock_ms;
  world.originMs = pin.clock_ms - BASE_MS;
  if (world.stream === null || world.seed !== pin.seed) {
    world.stream = makeStream(pin.seed);
    world.seed = pin.seed;
  } else world.stream.reset();
}

/** Cancels every timer the current call made: it is over (or starts again), and its leftovers belong to nobody. */
function dropCallTimers() {
  const op = world.op;
  if (!op) return;
  for (const timer of [...op.live]) cancel(timer);
  op.live.clear();
}

/** The module timers start again from the start of the operation, whatever happened to them in the last one. */
function rearmKept() {
  for (const timer of world.kept) {
    const s = timer[kState];
    if (s.queued) schedule(timer, timer._idleTimeout);
  }
}

/**
 * Installs the world. `parts`: which of "clock", "timers" and "random" (all by default).
 * Call it once, before any module of the project is loaded, with the session's pin. `options.hopMs`: the pump
 * takes its turns on a real timer of that many milliseconds instead of on immediates (a worker the project
 * started, which no call ends: a timer that repeats must not keep its thread busy).
 */
function install(pin, parts, options) {
  world.pin = normalizePin(pin);
  restart();
  const want = new Set(parts || ["clock", "timers", "random"]);
  if (want.has("random")) installRandomnessHooks();
  if (want.has("clock")) installClockHooks();
  if (want.has("timers")) {
    if (options && options.hopMs > 0) world.hop = (fn) => real.setTimeout(fn, options.hopMs);
    installTimerHooks();
    installPendingTracking();
  }
}

/** Only the randomness, as one stream from `seed` that is never started again (the probe's seeded runs). */
function installRandomness(seed) {
  world.stream = makeStream(seed);
  world.seed = null;
  installRandomnessHooks();
}

/** An operation (a load, a call, a bench run) starts in `pin`; timers run while it lasts. `kind`: "load" or "run". */
function begin(pin, kind) {
  world.busy++;
  world.pin = pin;
  world.op = { kind: kind === "load" ? "load" : "run", live: new Set(), ended: false };
  restart();
  rearmKept();
  kick();
}

/** One more run of the same call inside an operation (a bench loop): the same world again, without the last run's timers. */
function again() {
  dropCallTimers();
  restart();
  rearmKept();
}

/** The operation is over: its timers go (the module's stay), the world goes back to the session's pin and the timers rest. */
function end(sessionPin) {
  dropCallTimers();
  if (world.op) world.op.ended = true;
  world.op = null;
  world.busy = Math.max(0, world.busy - 1);
  world.pin = sessionPin;
  restart();
}

/** Numbers for the tests: how many timers wait, how long the heap is, how much real work is counted. */
function stats() {
  return { queued, heap: heap.length, stale, kept: world.kept.size, pending: pending.count, ids: byId.size };
}

module.exports = {
  real,
  DEFAULT_PIN,
  normalizePin,
  makeStream,
  deriveSeed,
  install,
  installRandomness,
  begin,
  end,
  again,
  restart,
  track,
  trackWorker,
  toSeed,
  stats,
  /** The virtual clock in milliseconds since the epoch (a whole number). */
  now,
};
