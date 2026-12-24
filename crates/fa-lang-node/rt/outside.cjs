// fast-anything: the calls a program makes to the outside world, hooked once.
// The profile probe times them (the "io" sink); the capture probe records their answers and the harness
// answers from a recording (the "fx" sink). Both sinks are optional and set with configure(). In the
// harness the outside is also closed (close(), and closed.cjs): what has no recorded answer is refused.
//
// Covered: node:sqlite, better-sqlite3, pg, mysql2, fetch, http and https requests, fs reads and
// writes (sync, callback and promise), child processes. Keys are normalised like the Python adapter's:
// SQL literals become ?, whitespace collapses, IN lists collapse; HTTP is METHOD scheme://host/path with
// numeric and uuid-like segments as :id and no query.
"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const { fileURLToPath } = require("node:url");
const closed = require("./closed.cjs");

const hr = process.hrtime.bigint;
const sinks = { io: null, fx: null, loading: 0, closed: false, writes: null };

/** Sets the sinks. `io`: {begin(kind, key) -> token, end(token, durS, sample, fp)}. `fx`: see effects.cjs. */
function configure(io, fx) {
  sinks.io = io;
  sinks.fx = fx;
}

/** Closes the outside world for this thread (the harness): see closed.cjs. `shown(path)`: how a path is written in a refusal; `root`: the project's folder, which is never a temporary place. */
function close(shown, root) {
  sinks.closed = true;
  closed.install(sinks.fx, shown, root);
}

/**
 * Sets the sink that is told about every call that changes something outside (the probe's `writes` list):
 * `{sql(key, params), http(key, body), subprocess(key, args), file(path, removed)}`.
 */
function listWrites(writes) {
  sinks.writes = writes;
}

/** Calls made while Node is loading modules are not the program's own: the loader raises this. */
function loading(delta) {
  sinks.loading += delta;
}

/**
 * Node reads a CommonJS file with the public `fs` while it loads it. Those reads are not the program's own:
 * `loading` is raised from the start of the extension handler (the read) until the module's code starts
 * to run (`_compile`), and again while the handler finishes.
 */
function guardExtensions() {
  const Module = require("node:module").Module;
  const reading = new WeakSet();
  for (const ext of Object.keys(Module._extensions)) {
    const handler = Module._extensions[ext];
    if (typeof handler !== "function") continue;
    Module._extensions[ext] = function guarded(module, filename) {
      reading.add(module);
      sinks.loading++;
      try {
        return handler.apply(this, arguments); /*fa:real*/
      } finally {
        if (reading.delete(module)) sinks.loading--;
      }
    };
  }
  const compile = Module.prototype._compile;
  Module.prototype._compile = function guardedCompile(...rest) {
    if (!reading.has(this)) return compile.apply(this, rest); /*fa:real*/
    reading.delete(this);
    sinks.loading--;
    try {
      return compile.apply(this, rest); /*fa:real*/
    } finally {
      reading.add(this);
      sinks.loading++;
    }
  };
}

// ------------------------------------------------------------------ keys

const SQL_STRING = /'(?:[^']|'')*'/g;
const SQL_NUMBER = /(?<![\w.$:@#])(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+)(?!\w)/g;
const SQL_PERCENT = /%\(\w+\)s|%s/g;
const SQL_COMMENT = /\/\*[\s\S]*?\*\/|--[^\n]*/g;
const SQL_IN_LIST = /\bIN\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/gi;
const SQL_ROWS = /(\(\?(?:, ?\?)*\))(?:, ?\1)+/g;

/**
 * The SQL statement with its literals replaced by ?, IN lists and multi-row VALUES collapsed and
 * whitespace squeezed. The steps and their order are the Python adapter's (fast_hooks.normalize_sql):
 * strings first, then comments, so a literal holding `--` cannot cut the statement short.
 */
function normalizeSql(sql) {
  try {
    let s = String(sql);
    s = s.replace(SQL_STRING, "?").replace(SQL_COMMENT, " ");
    s = s.replace(SQL_PERCENT, "?").replace(SQL_NUMBER, "?");
    s = s.replace(/\s+/g, " ").trim().replace(/;+$/, "").trim();
    s = s.replace(SQL_IN_LIST, "IN (?)");
    return s.replace(SQL_ROWS, "$1");
  } catch {
    return String(sql).slice(0, 200);
  }
}

const UUIDISH = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** `GET https://host/orders/:id`: no query, numeric and uuid-like path segments as :id. */
function httpKey(method, urlText) {
  let u;
  try {
    u = new URL(urlText);
  } catch {
    return `${String(method || "GET").toUpperCase()} ${String(urlText).split("?")[0]}`;
  }
  const segments = u.pathname.split("/").map((seg) => (/^\d+$/.test(seg) || UUIDISH.test(seg) ? ":id" : seg));
  return `${String(method || "GET").toUpperCase()} ${u.protocol}//${u.host}${segments.join("/")}`;
}

function safeJson(value) {
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
  } catch {
    return String(value);
  }
}

const isThenable = (v) => v !== null && (typeof v === "object" || typeof v === "function") && typeof v.then === "function";

// ------------------------------------------------------------------ the invoker

/** An answer that hands the question on to the real call (a recorded read that kept no content). */
const PASS = Symbol("fast-anything.pass");

/** How many hooked file writes are running right now: one that calls another (appendFileSync calls writeFileSync) is one write. */
let writeDepth = 0;

/**
 * Runs one hooked call. `op`: { kind, key, sample, fp, fx?, deny?, receiver?, completion } where `fx` is
 * { kind, key, request, capture(result) -> value to record,
 *   answer(recorded, self, args, recordedRequest) -> return value (or PASS),
 *   live() -> true when a question with no recorded answer may be asked for real,
 *   refused(self, args) -> what the code gets when it may not }.
 * `deny(self, args)` is for a call that can never be answered (a database server): in a closed world it is refused.
 * `receiver()` is the object the real call is made on, when it is not the one the code used.
 */
function invoke(op, real, self, args) {
  const fx = sinks.fx;
  const active = fx ? fx.context() : null;
  const world = !!(active && active.closed);
  // a call that is not recorded (a file write, a program started) still tells the recording it happened
  if (active && !world && !op.fx && fx.touch) fx.touch(active, op.kind);
  if (world) {
    if (op.fx) {
      if (op.fx.deferred) return op.fx.deferred(active, args);
      const hit = fx.take(active, op.fx.kind, op.fx.key, op.fx.request);
      // a database that is really there (in memory, or a file in the temporary folder) answers for itself: the
      // recorded answer is only marked as asked for
      const useRecording = hit.found && !(op.fx.real && op.fx.real(self, args));
      if (useRecording) {
        const answer = op.fx.answer(hit.response, self, args, hit.request);
        if (answer !== PASS) return answer;
      } else if (!op.fx.live || !op.fx.live()) {
        fx.refuse(active, op.fx.kind, hit.inexact ? op.fx.key + " (other values than recorded)" : op.fx.key);
        return op.fx.refused(self, args);
      }
    } else if (op.deny) {
      fx.refuse(active, op.kind, op.key);
      return op.deny(self, args);
    }
  }
  const ctx = op.fx && active && !world ? active : null;
  // calls that change something outside are listed in call order (see listWrites)
  const nested = op.kind === "file-write" && writeDepth > 0;
  const writes = sinks.writes;
  const pending = writes && op.write && !nested ? [].concat(op.write).map((desc) => ({ desc, slot: writes.reserve(desc) })) : [];
  const late = pending.length === 1 && pending[0].desc.late ? pending[0] : null;
  // `keepOnError(error)` on a write says it counts although the call failed (a program that ran and exited with an error)
  const settle = (ok, error) => {
    if (late) return;
    for (const { desc, slot } of pending) {
      if (!slot) continue;
      if (ok || (desc.keepOnError && desc.keepOnError(error))) writes.complete(slot);
      else writes.cancel(slot);
    }
  };
  const io = sinks.io && !sinks.loading && !nested ? sinks.io : null;
  const token = io ? io.begin(op.kind, op.key) : null;
  const t0 = hr();
  const entry = ctx ? fx.reserve(ctx, op.fx.kind, op.fx.key, op.fx.request) : null;
  let done = false;
  const finish = (value, failed, error) => {
    if (done) return;
    done = true;
    if (token) io.end(token, Number(hr() - t0) / 1e9, op.sample, op.fp);
    settle(!failed, error);
    if (late && late.slot) {
      if (failed) {
        if (!late.desc.keep) writes.cancel(late.slot);
      } else if (late.desc.settled) late.desc.settled(value, (digest) => writes.complete(late.slot, digest), () => writes.cancel(late.slot));
    }
    if (entry && !failed) {
      try {
        fx.fill(ctx, entry, op.fx.capture(value));
      } catch {
        fx.drop(ctx, entry);
      }
    } else if (entry) fx.drop(ctx, entry);
  };
  if (op.completion === "callback") {
    const at = args.length - 1;
    if (at >= 0 && typeof args[at] === "function") {
      const callback = args[at];
      args = args.slice();
      args[at] = function (...results) {
        finish(results[1], !!results[0]);
        return callback.apply(this, results);
      };
    }
  }
  let result;
  const counted = op.kind === "file-write";
  if (counted) writeDepth++;
  try {
    result = real.apply(op.receiver ? op.receiver() : self, args); /*fa:real*/
  } catch (error) {
    if (late && late.slot) {
      if (late.desc.keepOnError && late.desc.keepOnError(error)) writes.complete(late.slot);
      else writes.cancel(late.slot);
    }
    finish(undefined, true, error);
    throw error;
  } finally {
    if (counted) writeDepth--;
  }
  if (late && late.slot) late.desc.late(result, (digest) => writes.complete(late.slot, digest), () => writes.cancel(late.slot));
  if (op.completion === "event") {
    op.attach(result, finish, entry);
    return result;
  }
  if (op.completion === "callback") return result;
  if (isThenable(result)) {
    result.then(
      (value) => finish(value, false),
      () => finish(undefined, true),
    );
    return result;
  }
  if (op.fx && op.fx.rewrite && entry) {
    // an answer that must be read before it is handed over (an iterator)
    const value = op.fx.rewrite(result);
    finish(value.record, false);
    return value.give;
  }
  if (op.iterator && result && typeof result.next === "function") {
    // the time of an iterator is the time spent producing its rows, until it is used up or dropped
    let spent = Number(hr() - t0) / 1e9;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (token) io.end(token, spent, op.sample, op.fp);
    };
    done = true; // the generic finish must not count this call a second time
    settle(true);
    const timed = {
      next(...a) {
        const started = hr();
        try {
          const step = result.next(...a); /*fa:real*/
          if (step.done) close();
          return step;
        } catch (error) {
          close();
          throw error;
        } finally {
          spent += Number(hr() - started) / 1e9;
        }
      },
      return(value) {
        close();
        return typeof result.return === "function" ? result.return(value) : { done: true, value };
      },
      [Symbol.iterator]() {
        return this;
      },
    };
    return timed;
  }
  finish(result, false);
  return result;
}

/** Replaces obj[name] with a version that asks `describe(self, args)` for an op (or null to pass through). */
function hookMethod(obj, name, describe) {
  if (!obj || typeof obj[name] !== "function") return false;
  const real = obj[name];
  if (real.__faHooked) return false;
  const hooked = function (...args) {
    let op = null;
    try {
      op = describe(this, args);
    } catch {
      op = null;
    }
    if (!op) return real.apply(this, args); /*fa:real*/
    return invoke(op, real, this, args);
  };
  Object.defineProperty(hooked, "name", { value: real.name, configurable: true });
  Object.defineProperty(hooked, "length", { value: real.length, configurable: true });
  hooked.__faHooked = true;
  hooked.__faOriginal = real;
  try {
    obj[name] = hooked;
  } catch {
    return false;
  }
  return true;
}

/// ------------------------------------------------------------------ digests and the calls that change something

/** The value with the keys of every object in sorted order (Rust writes objects with sorted keys, JavaScript in insertion order). */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

/** 16 hex characters of sha256 over the canonical JSON (sorted keys) of the wire encoding of `value`. */
function digestOf(value) {
  let text;
  try {
    text = JSON.stringify(canonical(require("./wire.cjs").encode(value)));
  } catch {
    text = JSON.stringify(String(value));
  }
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

const READ_WORDS = new Set(["SELECT", "EXPLAIN", "SHOW", "DESCRIBE", "DESC", "VALUES"]);
const TRANSACTION_WORDS = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "START"]);

/** Whether a WITH statement ends in a SELECT (and not an INSERT, UPDATE, DELETE...). */
function withIsRead(text) {
  let depth = 0;
  const words = /[()]|\b(SELECT|INSERT|UPDATE|DELETE|MERGE|REPLACE)\b/gi;
  let m;
  while ((m = words.exec(text))) {
    if (m[0] === "(") depth++;
    else if (m[0] === ")") depth--;
    else if (depth === 0) return m[1].toUpperCase() === "SELECT";
  }
  return true;
}

/** The words that begin a single statement, in one piece: `read`, `transaction` (BEGIN, COMMIT...: not a change) or `write`. */
function statementClass(piece) {
  const text = String(piece).replace(/^[\s(]+/, "");
  const word = (/^[A-Za-z]+/.exec(text) || [""])[0].toUpperCase();
  if (READ_WORDS.has(word)) return "read";
  if (word === "PRAGMA") return text.includes("=") ? "write" : "read";
  if (word === "WITH") return withIsRead(text) ? "read" : "write";
  if (TRANSACTION_WORDS.has(word)) return "transaction";
  return "write";
}

/**
 * The statements of one string, cut at the semicolons that are not inside a quoted name. (An unfinished quote cuts
 * at every semicolon: it is better to see a statement too many than to hide one.)
 */
function splitStatements(text) {
  const cut = (quoted) => {
    const out = [];
    let start = 0;
    let quote = null;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (quoted && (c === '"' || c === "`")) quote = c;
      else if (c === ";") {
        out.push(text.slice(start, i));
        start = i + 1;
      }
    }
    out.push(text.slice(start));
    return { out, open: quote !== null };
  };
  const careful = cut(true);
  return (careful.open ? cut(false).out : careful.out).filter((piece) => piece.trim() !== "");
}

/**
 * `read`, `transaction` or `write`, for a normalised string. A string with several statements is a write when any
 * of them is (`BEGIN; INSERT ...; COMMIT` is a write, `SELECT 1; DELETE FROM t` too), a transaction when all of
 * them are transaction control, and a read otherwise.
 */
function sqlClass(key) {
  const pieces = splitStatements(String(key));
  if (pieces.length === 0) return statementClass(key);
  const classes = pieces.map(statementClass);
  if (classes.includes("write")) return "write";
  return classes.every((c) => c === "transaction") ? "transaction" : "read";
}

const BODILESS = new Set(["GET", "HEAD", "OPTIONS"]);

let unreadCount = 0;

/** A digest for a body that could not be read: never shared with another body, so two such writes never look the same by accident. */
function unreadDigest() {
  unreadCount++;
  return `unread-${process.pid}-${unreadCount}-${hr()}`.slice(0, 40);
}

// Stream the canonical wire representation into the write digest. The decoder
// keeps up to two bytes between chunks so splitting the same body is harmless.
function wireBody() {
  const { StringDecoder } = require("node:string_decoder");
  const base64 = new StringDecoder("base64");
  const hash = crypto.createHash("sha256").update('{"$t":"bytes","b64":"');
  return {
    update(bytes) { hash.update(base64.write(bytes)); },
    finish() { return hash.update(base64.end() + '","class":"Buffer"}').digest("hex").slice(0, 16); },
  };
}

async function drain(stream) {
  const digest = wireBody();
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    digest.update(bytesOf(value) || Buffer.from(String(value)));
  }
  return digest.finish();
}

/** What a form holds, as plain data: each field's name and text, and for a file its name, type and a digest of its bytes. */
async function formDigest(form) {
  const fields = [];
  for (const [name, value] of form.entries()) {
    if (typeof value === "string") fields.push([name, value]);
    else {
      const bytes = Buffer.from(await value.arrayBuffer());
      fields.push([name, { file: value.name === undefined ? null : value.name, type: value.type, digest: digestOf(bytes) }]);
    }
  }
  return digestOf({ form: fields });
}

/**
 * The digest of what a `fetch` sends, and the arguments fetch is to be given (a stream body is split in two, one
 * half to read and one to send). A digest is a string when the body is in memory, otherwise a promise of one.
 * A body that cannot be read gets a digest of its own, never one that other bodies share.
 */
function fetchBody(input, init) {
  const body = init && init.body !== undefined ? init.body : undefined;
  const args = [input, init];
  try {
    if (body === undefined && init && "body" in init) return { digest: digestOf(null), args };
    if (body === undefined) {
      if (input && typeof input === "object" && typeof input.clone === "function" && typeof input.arrayBuffer === "function") {
        if (input.bodyUsed) return { digest: unreadDigest(), args };
        return { digest: input.clone().arrayBuffer().then((buf) => digestOf(Buffer.from(buf))), args };
      }
      return { digest: digestOf(null), args };
    }
    if (body === null) return { digest: digestOf(null), args };
    const bytes = bytesOf(body);
    if (bytes) return { digest: digestOf(bytes), args };
    if (body instanceof URLSearchParams) return { digest: digestOf(Buffer.from(body.toString())), args };
    if (typeof Blob === "function" && body instanceof Blob) return { digest: body.arrayBuffer().then((buf) => digestOf(Buffer.from(buf))), args };
    if (typeof FormData === "function" && body instanceof FormData) return { digest: formDigest(body), args };
    if (typeof ReadableStream === "function" && body instanceof ReadableStream && !body.locked) {
      const [mine, theirs] = body.tee();
      return { digest: drain(mine), args: [input, { ...init, body: theirs, duplex: init.duplex || "half" }] };
    }
  } catch {
    // fall through: the body cannot be read
  }
  return { digest: unreadDigest(), args };
}

// ------------------------------------------------------------------ SQL

const sqlOf = new WeakMap();
const dbOf = new WeakMap(); // statement -> the database it came from
const standIns = new WeakMap(); // statement that answers from a recording -> what it needs to make a real one
const foreignDbs = new WeakSet(); // databases that are only stand-ins for a file the harness may not open
const guardedClasses = new WeakSet();
const patchedProtos = new WeakSet();
const stubs = new Map(); // database class -> a statement from a throw-away in-memory database

function sqlOp(sql, params, extraFx, extraOp) {
  const key = normalizeSql(sql);
  const raw = String(sql);
  const op = {
    kind: "sql",
    key,
    sample: raw.length > 300 ? raw.slice(0, 300) + "..." : raw,
    fp: raw + "\u0000" + safeJson(params),
    // the keys of what is written down are in sorted order, so it stays a plain JSON object (see wire.cjs)
    fx: { kind: "sql", key, request: params.length ? { params, sql: raw } : { sql: raw }, live: () => false, ...extraFx },
    ...extraOp,
  };
  if (sinks.writes && sqlClass(key) === "write") op.write = { kind: "sql", key, digest: digestOf(params) };
  return op;
}

/** What a refused statement does: an sqlite file that cannot be opened. Module-level setup (`exec`) is let through. */
function refusedSql(label, name) {
  return () => {
    const ctx = sinks.fx && sinks.fx.context();
    if (name === "exec" && ctx && ctx.idle) return undefined;
    throw closed.sqliteOpenError(label);
  };
}

/** The real statement behind a stand-in, made when a question has no recorded answer. */
function realStatement(info) {
  if (!info.real) {
    info.real = info.prepare.call(info.db, info.sql);
    try {
      sqlOf.set(info.real, info.sql);
      dbOf.set(info.real, info.db);
      patchStatementProto(info.real, info.label);
    } catch {
      // a statement that cannot be patched stays untimed
    }
  }
  return info.real;
}

/** Hooks the statement methods on the prototype of `stmt` once. */
function patchStatementProto(stmt, label) {
  const proto = Object.getPrototypeOf(stmt);
  if (!proto || patchedProtos.has(proto)) return;
  patchedProtos.add(proto);
  const sqlFor = (self) => sqlOf.get(self) || self.sourceSQL || self.source || "";
  const closing = (self, name) => {
    const foreign = foreignDbs.has(dbOf.get(self));
    const stand = standIns.get(self);
    return { fx: { live: () => !foreign, real: () => !foreign, refused: refusedSql(label, name) }, op: stand ? { receiver: () => realStatement(stand) } : {} };
  };
  for (const name of ["run", "get", "all"]) {
    hookMethod(proto, name, (self, args) => {
      const c = closing(self, name);
      return sqlOp(sqlFor(self), args, { capture: (value) => value, answer: (recorded) => recorded, ...c.fx }, c.op);
    });
  }
  hookMethod(proto, "iterate", (self, args) => {
    const c = closing(self, "iterate");
    const op = sqlOp(
      sqlFor(self),
      args,
      {
        capture: (rows) => rows,
        answer: (recorded) => (Array.isArray(recorded) ? recorded : [])[Symbol.iterator](),
        rewrite: (iterator) => {
          const rows = [...iterator];
          return { record: rows, give: rows[Symbol.iterator]() };
        },
        ...c.fx,
      },
      c.op,
    );
    op.iterator = true;
    return op;
  });
}

/** A statement that holds nothing and answers from the recording; the real one is made only if a question has no recorded answer. */
function standInFor(Database, prepare, db, sql, label) {
  let stub = stubs.get(Database);
  if (!stub) {
    const memory = new Database(":memory:");
    stub = prepare.call(memory, "select 1");
    patchStatementProto(stub, label);
    stubs.set(Database, stub);
  }
  const stmt = Object.create(Object.getPrototypeOf(stub));
  Object.defineProperty(stmt, "sourceSQL", { value: String(sql) });
  sqlOf.set(stmt, sql);
  dbOf.set(stmt, db);
  standIns.set(stmt, { db, sql, prepare, label, real: null });
  return stmt;
}

/**
 * In a closed world a database on a file the harness may not touch is never opened. At call time with nothing
 * recorded the open fails as it does for a file that cannot be opened; otherwise (a module that opens its
 * database while it loads, or a case that has recorded statements) the code gets an empty in-memory database
 * that is only a stand-in: its statements are answered from the recording, and refused when there is none.
 */
function guardConstructor(Database, label) {
  const guarded = new Proxy(Database, {
    construct(target, args, newTarget) {
      if (closed.sqliteTarget(args[0]) !== "foreign") return Reflect.construct(target, args, newTarget); /*fa:real*/
      const fx = sinks.fx;
      const ctx = fx ? fx.context() : null;
      const atCall = !!(ctx && ctx.closed && !ctx.idle);
      if (atCall && !ctx.replay.queue.some((q) => q.effect.kind === "sql")) {
        fx.refuse(ctx, "sql", `open ${closed.shown(args[0])}`);
        throw closed.sqliteOpenError(label);
      }
      const stand = Reflect.construct(target, [":memory:"], newTarget);
      foreignDbs.add(stand);
      return stand;
    },
  });
  guardedClasses.add(guarded);
  return guarded;
}

/** node:sqlite and better-sqlite3 share a shape: Database.exec/prepare and statement run/get/all/iterate. Returns the class code should see. */
function patchSqliteDatabase(Database, label) {
  if (!Database || !Database.prototype || guardedClasses.has(Database)) return Database;
  const proto = Database.prototype;
  hookMethod(proto, "exec", (self, args) =>
    sqlOp(args[0], [], {
      capture: () => null,
      answer: () => undefined,
      live: () => !foreignDbs.has(self),
      real: () => !foreignDbs.has(self),
      refused: refusedSql(label, "exec"),
    }),
  );
  const prepare = proto.prepare;
  if (typeof prepare === "function" && !prepare.__faHooked) {
    const hooked = function (...args) {
      const fx = sinks.fx;
      const ctx = fx ? fx.context() : null;
      // a database the harness may not open is only a stand-in (it has no tables): its statements are answered from the recording
      if (ctx && ctx.closed && foreignDbs.has(this)) return standInFor(Database, prepare, this, args[0], label);
      const stmt = prepare.apply(this, args);
      try {
        sqlOf.set(stmt, args[0]);
        dbOf.set(stmt, this);
        patchStatementProto(stmt, label);
      } catch {
        // statements that cannot be patched stay untimed
      }
      return stmt;
    };
    Object.defineProperty(hooked, "name", { value: "prepare", configurable: true });
    hooked.__faHooked = true;
    proto.prepare = hooked;
  }
  return sinks.closed ? guardConstructor(Database, label) : Database;
}

function patchNodeSqlite(mod) {
  if (!mod || !mod.DatabaseSync) return;
  const guarded = patchSqliteDatabase(mod.DatabaseSync, "node:sqlite");
  if (guarded === mod.DatabaseSync) return;
  try {
    mod.DatabaseSync = guarded;
    require("node:module").syncBuiltinESMExports();
  } catch {
    // a module that cannot be changed keeps the real class: a database file would then be opened for real
  }
}

/** Returns the class code should see (a guard around it in a closed world). */
function patchBetterSqlite(Database) {
  return patchSqliteDatabase(Database, "better-sqlite3");
}

/** What a query to a database server gets when nothing can answer it: a refused connection. */
function serverDenied(self, args, defaultPort) {
  const config = (self && self.connectionParameters) || (self && self.config) || self || {};
  const err = closed.connectRefused(config.host || "localhost", config.port || defaultPort);
  const callback = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
  if (callback) {
    process.nextTick(callback, err);
    return undefined;
  }
  return Promise.reject(err);
}

function patchPg(pg) {
  const Client = pg && (pg.Client || (pg.default && pg.default.Client));
  if (!Client || !Client.prototype) return;
  hookMethod(Client.prototype, "query", (_self, args) => {
    const first = args[0];
    const text = typeof first === "string" ? first : first && typeof first.text === "string" ? first.text : null;
    if (text === null) return null;
    const values = Array.isArray(args[1]) ? args[1] : first && Array.isArray(first.values) ? first.values : [];
    const op = sqlOp(text, values);
    op.fx = undefined;
    op.completion = typeof args[args.length - 1] === "function" ? "callback" : "auto";
    op.deny = (self, a) => serverDenied(self, a, 5432);
    return op;
  });
}

function patchMysql2(mod) {
  const Connection = typeof mod === "function" && mod.prototype && mod.prototype.execute ? mod : mod && mod.Connection;
  if (!Connection || !Connection.prototype) return;
  for (const name of ["query", "execute"]) {
    hookMethod(Connection.prototype, name, (_self, args) => {
      const first = args[0];
      const text = typeof first === "string" ? first : first && typeof first.sql === "string" ? first.sql : null;
      if (text === null || typeof args[args.length - 1] !== "function") return null;
      const values = Array.isArray(args[1]) ? args[1] : first && Array.isArray(first.values) ? first.values : [];
      const op = sqlOp(text, values);
      op.fx = undefined;
      op.completion = "callback";
      op.deny = (self, a) => serverDenied(self, a, 3306);
      return op;
    });
  }
}

// ------------------------------------------------------------------ HTTP

function bytesOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return Buffer.from(value);
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return null;
}

const NULL_BODY = new Set([101, 204, 205, 304]);
const bodyHash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const EMPTY_BODY = bodyHash("");

// Capture only the digest. A stream or a Request with its own unread body
// cannot be examined synchronously without interfering with delivery.
function fetchSignature(input, init) {
  const body = init?.body;
  if (body == null) return input?.body == null ? EMPTY_BODY : null;
  if (body instanceof URLSearchParams) return bodyHash(body.toString());
  const bytes = bytesOf(body);
  return bytes ? bodyHash(bytes) : null;
}

/** The same object with its keys in sorted order (a plain JSON object on the wire, not a dict). */
function sortedKeys(object) {
  const out = {};
  for (const key of Object.keys(object).sort()) out[key] = object[key];
  return out;
}

/** `TypeError: fetch failed`, caused by a refused connection: what fetch gives when nobody listens. */
function fetchRefused(url) {
  let host = "localhost";
  let port;
  try {
    const u = new URL(url);
    host = u.hostname;
    port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  } catch {
    // a text that is not a URL: fetch itself would have failed in another way
  }
  const err = new TypeError("fetch failed");
  err.cause = closed.connectRefused(host, port);
  return err;
}

function patchFetch() {
  const original = globalThis.fetch;
  if (typeof original !== "function" || original.__faHooked) return;
  const hooked = function fetch(input, init) {
    let op = null;
    let callArgs = [input, init];
    try {
      let method = "GET";
      let url = "";
      if (typeof input === "string" || input instanceof URL) url = String(input);
      else if (input && typeof input.url === "string") {
        url = input.url;
        method = input.method || method;
      }
      if (init && init.method) method = init.method;
      const key = httpKey(method, url);
      const verb = String(method).toUpperCase();
      op = {
        kind: "http",
        key,
        sample: `${verb} ${url}`,
        fp: `${verb} ${url}`,
        fx: {
          kind: "http",
          key,
          request: { bodySha256: sinks.fx?.context() ? fetchSignature(input, init) : null, method: verb, url },
          live: () => false,
          refused: () => Promise.reject(fetchRefused(url)),
          capture: (response) => {
            const copy = response.clone();
            const head = { headers: sortedKeys(Object.fromEntries(response.headers.entries())), status: response.status, statusText: response.statusText };
            return copy.arrayBuffer().then((buf) => ({ body: Buffer.from(buf), ...head }));
          },
          answer: (recorded) => {
            const body = recorded.body === null || NULL_BODY.has(recorded.status) ? null : recorded.body;
            return Promise.resolve(new Response(body, { status: recorded.status, statusText: recorded.statusText, headers: recorded.headers }));
          },
        },
      };
      if (sinks.writes && !BODILESS.has(verb)) {
        // the body is read before fetch gets it; the write is complete when its digest is. It counts whatever fetch
        // answers: the request may well have reached the server (and one that never left only leaves a refused list entry)
        const read = fetchBody(input, init);
        callArgs = read.args;
        op.write = {
          kind: "http",
          key,
          keep: true,
          late: (_promise, complete) => Promise.resolve(read.digest).then(complete, () => complete(unreadDigest())),
        };
      }
    } catch {
      op = null;
    }
    if (!op) return original.apply(this, arguments); /*fa:real*/
    return invoke(op, original, this, callArgs);
  };
  hooked.__faHooked = true;
  hooked.__faOriginal = original;
  Object.defineProperty(hooked, "name", { value: "fetch", configurable: true });
  globalThis.fetch = hooked;
}

function requestTarget(defaultProtocol, args) {
  let [a, b] = args;
  let opts = {};
  let url = null;
  if (typeof a === "string" || a instanceof URL) {
    try {
      url = new URL(String(a));
    } catch {
      return null;
    }
    opts = b && typeof b === "object" && typeof b !== "function" ? b : {};
  } else if (a && typeof a === "object") opts = a;
  else return null;
  const protocol = url ? url.protocol : opts.protocol || defaultProtocol;
  const host = url ? url.host : `${opts.hostname || opts.host || "localhost"}${opts.port ? ":" + opts.port : ""}`;
  const pathname = url ? url.pathname + url.search : opts.path || "/";
  return {
    method: (opts.method || "GET").toUpperCase(),
    full: `${protocol}//${host}${pathname}`,
    host: url ? url.hostname : opts.hostname || opts.host || "localhost",
    port: url ? url.port : opts.port,
    protocol,
  };
}

// Match only after end(), including all write() chunks. The fake request
// consumes its input as it arrives, even for bodies above the stream buffer.
function fakeClientRequest(args, answer) {
  const { Writable, Readable } = require("node:stream");
  const hash = crypto.createHash("sha256");
  const req = new Writable({
    write(chunk, _encoding, done) {
      hash.update(chunk);
      done();
    },
  });
  req.setHeader = () => req;
  req.getHeader = () => undefined;
  req.removeHeader = () => req;
  req.setTimeout = () => req;
  req.setNoDelay = () => req;
  req.flushHeaders = () => {};
  req.abort = () => req.destroy();
  const callback = args.find((x) => typeof x === "function");
  req.once("finish", () => {
    const recorded = answer(hash.digest("hex"));
    setImmediate(() => {
      if (!recorded) {
        req.emit("error", Object.assign(new Error("No matching recorded request"), { code: "ECONNREFUSED" }));
        return;
      }
      const headers = {};
      for (const [k, v] of Object.entries(recorded.headers || {})) headers[k.toLowerCase()] = v;
      const res = Readable.from(recorded.body && recorded.body.length ? [Buffer.from(recorded.body)] : []);
      res.statusCode = recorded.status;
      res.statusMessage = recorded.statusText || "";
      res.headers = headers;
      res.rawHeaders = Object.entries(headers).flat();
      res.httpVersion = "1.1";
      if (callback) callback(res);
      req.emit("response", res);
    });
  });
  return req;
}

/**
 * The request a refused call gets back: a real one, whose connection is refused. `original` is the real
 * `http.request`; it is given a way to open its connection that answers "connection refused" at once, so the
 * code sees an 'error' event on a real ClientRequest, as it would if nobody listened.
 */
function refusedRequest(original, self, args, target) {
  // (with an agent of its own, a request would not use the connection it is given)
  const refused = (_options, done) => done(closed.connectRefused(target.host, Number(target.port) || (target.protocol === "https:" ? 443 : 80)));
  const [a, b] = args;
  let given;
  if (typeof a === "string" || a instanceof URL) {
    const opts = b && typeof b === "object" ? b : {};
    given = [a, { ...opts, agent: undefined, createConnection: refused }, ...args.slice(typeof b === "function" ? 1 : 2)];
  } else given = [{ ...a, agent: undefined, createConnection: refused }, ...args.slice(1)];
  return original.apply(self, given); /*fa:real*/
}

/** Hash chunks incrementally. Never collapse two large bodies to their size. */
function watchRequestBody(req, finish, writeLog = false) {
  const hash = writeLog ? wireBody() : crypto.createHash("sha256");
  const keep = (chunk, encoding) => {
    if (chunk === undefined || chunk === null || typeof chunk === "function") return;
    if (req.writableEnded || req.destroyed) return;
    hash.update(typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined) : chunk);
  };
  const write = req.write;
  const end = req.end;
  req.write = function (chunk, encoding, callback) {
    keep(chunk, encoding);
    return write.call(this, chunk, encoding, callback);
  };
  req.end = function (chunk, encoding, callback) {
    keep(chunk, encoding);
    return end.call(this, chunk, encoding, callback);
  };
  req.once("finish", () => finish(writeLog ? hash.finish() : hash.digest("hex")));
}

function patchHttpModule(mod, defaultProtocol) {
  for (const name of ["request", "get"]) {
    hookMethod(mod, name, (_self, args) => {
      const target = requestTarget(defaultProtocol, args);
      if (!target) return null;
      const key = httpKey(target.method, target.full);
      const fx = sinks.fx;
      const ctx = fx ? fx.context() : null;
      const record = !!(ctx && !ctx.closed);
      const seen = { head: null, chunks: [] };
      const original = mod[name].__faOriginal;
      const op = {
        kind: "http",
        key,
        sample: `${target.method} ${target.full}`,
        fp: `${target.method} ${target.full}`,
        completion: "event",
        attach: (req, finish, entry) => {
          if (!req || typeof req.once !== "function") {
            finish(undefined, false);
            return;
          }
          if (entry?.request && name === "request") {
            watchRequestBody(req, digest => { entry.request.bodySha256 = digest; });
          }
          req.once("response", (res) => {
            if (record) {
              seen.head = { headers: sortedKeys({ ...res.headers }), status: res.statusCode, statusText: res.statusMessage || "" };
              const push = res.push;
              // the bytes are copied as they enter the stream, whether or not the program reads them
              res.push = function (chunk) {
                if (chunk !== null && chunk !== undefined) seen.chunks.push(Buffer.from(chunk));
                return push.call(this, chunk);
              };
            }
            // the wait is over when the whole answer has arrived; the socket can stay open long after
            // that, and counting until it closes makes calls made one after another look overlapped
            res.once("end", () => finish(undefined, false));
          });
          // a body nobody reads never ends, and a failed request never answers: the close is the fallback
          req.once("close", () => finish(undefined, seen.head === null && record));
        },
        fx: {
          kind: "http",
          key,
          request: { bodySha256: name === "get" ? EMPTY_BODY : null, method: target.method, url: target.full },
          deferred: name === "get" || !ctx?.replay?.stubbed ? null : (active, args) => {
            active.pendingRequests++;
            return fakeClientRequest(args, bodySha256 => {
              active.pendingRequests--;
              const hit = fx.take(active, "http", key, { bodySha256, method: target.method, url: target.full });
              if (!hit.found) fx.refuse(active, "http", hit.inexact ? key + " (other values than recorded)" : key);
              return hit.response;
            });
          },
          live: () => false,
          refused: (self, a) => refusedRequest(original, self, a, target),
          capture: () => ({ body: Buffer.concat(seen.chunks), ...seen.head }),
          answer: (recorded, _s, a) => {
            const req = fakeClientRequest(a, () => recorded);
            if (name === "get") req.end();
            return req;
          },
        },
      };
      if (sinks.writes && !BODILESS.has(target.method)) {
        op.write = {
          kind: "http",
          key,
          late: (req, complete, cancel) => {
            if (!req || typeof req.once !== "function") return complete(digestOf(null));
            watchRequestBody(req, complete, true);
            req.once("error", cancel);
            return undefined;
          },
        };
      }
      return op;
    });
  }
}

// ------------------------------------------------------------------ files and processes

function fileKey(target) {
  if (typeof target === "string") return target;
  if (target instanceof URL) {
    try {
      return fileURLToPath(target);
    } catch {
      return null;
    }
  }
  if (Buffer.isBuffer(target)) return target.toString();
  return null;
}

function encodingOf(options) {
  const named = typeof options === "string" ? options : options && typeof options === "object" && typeof options.encoding === "string" ? options.encoding : null;
  return named === "buffer" ? null : named;
}

function flagOf(options) {
  return options && typeof options === "object" && options.flag !== undefined ? options.flag : "r";
}

/** The largest file whose content a recording keeps. */
const MAX_KEPT_FILE = 64 * 1024;

/** What a recorded file read keeps: its size, a digest of its bytes and, when small, the content itself (`text` or `b64`). */
function fileResponse(value, encoding) {
  const bytes = typeof value === "string" ? Buffer.from(value, encoding || "utf8") : Buffer.isBuffer(value) ? value : Buffer.alloc(0);
  const digest = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  if (bytes.length > MAX_KEPT_FILE) return { digest, size: bytes.length };
  // (the keys are in sorted order: b64 or text, then digest, then size)
  return typeof value === "string" ? { digest, size: bytes.length, text: value } : { b64: bytes.toString("base64"), digest, size: bytes.length };
}

/** How a read is answered from a recording, by the way the caller asked for it. A recording without content hands the read to the real file. */
function readAnswer(flavour, encoding) {
  const content = (recorded, request) => {
    if (!recorded || typeof recorded !== "object") return undefined;
    let bytes;
    if (typeof recorded.text === "string") bytes = Buffer.from(recorded.text, (request && typeof request.encoding === "string" && request.encoding) || "utf8");
    else if (typeof recorded.b64 === "string") bytes = Buffer.from(recorded.b64, "base64");
    else return undefined;
    return encoding ? bytes.toString(encoding) : bytes;
  };
  return (recorded, _self, args, request) => {
    const value = content(recorded, request);
    if (value === undefined) return PASS;
    if (flavour === "promise") return Promise.resolve(value);
    if (flavour === "callback") {
      const callback = args[args.length - 1];
      process.nextTick(callback, null, value);
      return undefined;
    }
    return value;
  };
}

/** The path the way the report shows it, and the absolute one. */
function describePathOf(describePath, raw) {
  return { shown: describePath ? describePath(raw) : raw, abs: require("node:path").resolve(raw) };
}

function fileReadOp(describePath, flavour) {
  return (_self, args) => {
    if (sinks.loading) return null;
    const raw = fileKey(args[0]);
    if (raw === null) return null;
    const { shown } = describePathOf(describePath, raw);
    const op = { kind: "file-read", key: shown, sample: shown, fp: shown };
    if (flavour) {
      const encoding = encodingOf(args[1]);
      op.fx = {
        kind: "file-read",
        key: shown,
        request: { encoding, flag: flagOf(args[1]) },
        live: () => true,
        refused: () => undefined,
        capture: (value) => fileResponse(value, encoding),
        answer: readAnswer(flavour, encoding),
      };
    }
    return op;
  };
}

/** Whether a listed write goes to a place that is not the project's concern: the temporary folder and .fast/. */
const isScratchFile = (abs, key) => closed.isTemp(abs) || /^\.fast(?:\/|$)/.test(key);

/** The files a call changes, as write descriptors, from the name of the call and its arguments. */
function fileWrites(base, args, describePath) {
  const one = (value, removed) => {
    const raw = fileKey(value);
    if (raw === null) return [];
    const { shown, abs } = describePathOf(describePath, raw);
    if (isScratchFile(abs, shown)) return [];
    return [{ kind: "file-write", key: shown, file: abs, removed: !!removed }];
  };
  switch (base) {
    case "writeFile":
    case "appendFile":
    case "truncate":
      return one(args[0], false);
    case "rm":
    case "unlink":
    case "rmdir":
      return one(args[0], true);
    case "rename":
      return [...one(args[0], true), ...one(args[1], false)];
    case "copyFile":
    case "cp":
      return one(args[1], false);
    default:
      return [];
  }
}

function fileWriteOp(base, describePath, flavour) {
  return (_self, args) => {
    if (sinks.loading) return null;
    const raw = fileKey(args[0]);
    if (raw === null) return null;
    const { shown } = describePathOf(describePath, raw);
    const op = { kind: "file-write", key: shown, sample: shown, fp: shown };
    if (flavour === "callback" && typeof args[args.length - 1] === "function") op.completion = "callback";
    if (sinks.writes) {
      const list = fileWrites(base, args, describePath);
      if (list.length) op.write = list;
    }
    return op;
  };
}

const WRITE_CALLS = ["writeFile", "appendFile"];
/** Other ways of changing the file system: timed in the file-write group, and noted by a recording. */
const MUTATORS = ["mkdir", "rm", "rmdir", "unlink", "rename", "copyFile", "cp", "truncate", "symlink", "link", "chmod", "chown", "utimes", "mkdtemp"];

/** The files that are open for writing, by descriptor; their content is read when they are closed. */
const openFds = new Map();

function opensForWriting(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === "number") {
    const c = fs.constants;
    return (flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_APPEND | c.O_TRUNC)) !== 0;
  }
  return /[wa+]/.test(String(flags));
}

function patchWriteHandles(describePath) {
  const openOp = (_self, args) => {
    if (sinks.loading || !sinks.writes) return null;
    const raw = fileKey(args[0]);
    if (raw === null) return null;
    if (!opensForWriting(typeof args[1] === "function" ? undefined : args[1])) return null;
    const { shown, abs } = describePathOf(describePath, raw);
    if (isScratchFile(abs, shown)) return null;
    return {
      kind: "file-write",
      key: shown,
      sample: shown,
      fp: shown,
      completion: typeof args[args.length - 1] === "function" ? "callback" : "auto",
      write: {
        kind: "file-write",
        key: shown,
        file: abs,
        removed: false,
        late: () => undefined,
        // the call returns the descriptor (or a handle): the file counts when it is closed
        settled: (handle, complete, cancel) => {
          if (typeof handle === "number") openFds.set(handle, { complete, cancel });
          else if (handle && typeof handle.close === "function") {
            const close = handle.close;
            handle.close = function () {
              return close.apply(this, arguments).then((value) => {
                complete();
                return value;
              });
            };
          } else cancel();
        },
      },
    };
  };
  hookMethod(fs, "openSync", openOp);
  hookMethod(fs, "open", openOp);
  if (fs.promises) hookMethod(fs.promises, "open", openOp);
  const realCloseSync = fs.closeSync;
  if (typeof realCloseSync === "function" && !realCloseSync.__faHooked) {
    const closeSync = function closeSync(fd) {
      const result = realCloseSync.apply(this, arguments);
      const entry = openFds.get(fd);
      if (entry) {
        openFds.delete(fd);
        entry.complete();
      }
      return result;
    };
    closeSync.__faHooked = true;
    fs.closeSync = closeSync;
  }
  const realClose = fs.close;
  if (typeof realClose === "function" && !realClose.__faHooked) {
    const close = function close(fd, ...rest) {
      const entry = openFds.get(fd);
      const last = rest.length - 1;
      if (entry && last >= 0 && typeof rest[last] === "function") {
        const callback = rest[last];
        rest[last] = function (err, ...more) {
          openFds.delete(fd);
          if (!err) entry.complete();
          return callback.call(this, err, ...more);
        };
      }
      return realClose.call(this, fd, ...rest); /*fa:real*/
    };
    close.__faHooked = true;
    fs.close = close;
  }
}

function patchFs(displayPath, mutators) {
  hookMethod(fs, "readFileSync", fileReadOp(displayPath, "sync"));
  hookMethod(fs, "readFile", (self, args) => {
    const hasCallback = typeof args[args.length - 1] === "function";
    const op = fileReadOp(displayPath, hasCallback ? "callback" : null)(self, args);
    if (op && hasCallback) op.completion = "callback";
    return op;
  });
  if (fs.promises) hookMethod(fs.promises, "readFile", fileReadOp(displayPath, "promise"));
  for (const base of WRITE_CALLS) {
    hookMethod(fs, `${base}Sync`, fileWriteOp(base, displayPath, "sync"));
    hookMethod(fs, base, fileWriteOp(base, displayPath, "callback"));
    if (fs.promises) hookMethod(fs.promises, base, fileWriteOp(base, displayPath, "promise"));
  }
  if (mutators) {
    for (const base of MUTATORS) {
      hookMethod(fs, `${base}Sync`, fileWriteOp(base, displayPath, "sync"));
      hookMethod(fs, base, fileWriteOp(base, displayPath, "callback"));
      if (fs.promises) hookMethod(fs.promises, base, fileWriteOp(base, displayPath, "promise"));
    }
    hookMethod(fs, "createWriteStream", (_self, args) => {
      if (sinks.loading) return null;
      const raw = fileKey(args[0]);
      if (raw === null) return null;
      const { shown } = describePathOf(displayPath, raw);
      // (the file counts as written when its descriptor closes: see patchWriteHandles, which the stream opens through)
      return { kind: "file-write", key: shown, sample: shown, fp: shown };
    });
  }
  if (sinks.writes) patchWriteHandles(displayPath);
}

function commandText(file, args) {
  const program = String(file) === process.execPath ? "node" : String(file);
  const parts = [program, ...(Array.isArray(args) ? args : []).map(String)];
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** The program a command starts, as the list of writes names it: the file name, `node` for node itself. */
function programName(file) {
  const text = String(file);
  if (text === process.execPath) return "node";
  const base = require("node:path").basename(text);
  return base === "node.exe" ? "node" : base;
}

function patchChildProcess(cp) {
  const list = (value) => (Array.isArray(value) ? value : []);
  const command = (a) => ({ key: commandText(String(a[0]), []), program: String(a[0]).trim().split(/\s+/)[0], args: [String(a[0])] });
  const program = (a) => ({ key: commandText(String(a[0]), list(a[1])), program: a[0], args: list(a[1]) });
  const spec = {
    spawnSync: program,
    execFileSync: program,
    execSync: command,
    spawn: program,
    execFile: program,
    fork: (a) => ({ key: commandText("node", [String(a[0]), ...list(a[1])]), program: process.execPath, args: [String(a[0]), ...list(a[1])] }),
    exec: command,
  };
  for (const [name, describe] of Object.entries(spec)) {
    const sync = name.endsWith("Sync");
    hookMethod(cp, name, (_self, args) => {
      const d = describe(args);
      const op = { kind: "subprocess", key: d.key, sample: d.key, fp: d.key };
      if (sinks.writes) {
        // a program counts once it has started, whatever it exits with; one that could not be started (no such program) does not
        op.write = { kind: "subprocess", key: programName(d.program), digest: digestOf(d.args.map(String)), keepOnError: (error) => !!(error && error.pid > 0) };
        if (name === "spawnSync") op.write.late = (result, complete, cancel) => (result && result.pid > 0 ? complete() : cancel());
        else if (!sync) op.write.late = (child, complete, cancel) => (child && child.pid ? complete() : cancel());
      }
      if (!sync) {
        op.completion = "event";
        op.attach = (child, finish) => {
          if (child && typeof child.once === "function") child.once("close", () => finish(undefined, false));
          else finish(undefined, false);
        };
      }
      return op;
    });
  }
}

// The built-in modules that are hooked the moment the program first loads them, so a program that never
// uses them pays nothing (loading node:http alone costs several milliseconds).
const lazyBuiltins = { enabled: { http: false, https: false, child_process: false } };

const CLOSED_MODULES = new Set(["child_process", "dns", "dgram", "net", "http2"]);

/**
 * Called when a module has just been loaded (`id` is a builtin name or an absolute file path).
 * Returns what the code should get instead of `exported`, when that is not the same thing (a database class
 * with a guard around it), otherwise undefined.
 */
function moduleLoaded(id, exported) {
  try {
    const bare = String(id).replace(/^node:/, "");
    const isBuiltin = String(id).startsWith("node:") || !/[\\/]/.test(String(id));
    if (sinks.closed && isBuiltin && exported) {
      if (bare === "dns/promises") closed.patchModule("dns", require("node:dns"));
      else if (CLOSED_MODULES.has(bare)) closed.patchModule(bare, exported);
    }
    if (bare === "sqlite" && String(id).startsWith("node:")) patchNodeSqlite(exported);
    else if (lazyBuiltins.enabled[bare] && exported) {
      lazyBuiltins.enabled[bare] = false;
      if (bare === "child_process") {
        if (!sinks.closed) patchChildProcess(exported);
      } else patchHttpModule(exported, bare + ":");
    } else {
      const f = String(id).replace(/\\/g, "/");
      if (/\/node_modules\/better-sqlite3\/lib\/index\.js$/.test(f)) return patchBetterSqlite(exported);
      else if (/\/node_modules\/pg\/lib\/index\.js$/.test(f)) patchPg(exported);
      else if (/\/node_modules\/mysql2\/(?:index|lib\/connection)\.js$/.test(f)) patchMysql2(exported);
    }
  } catch {
    // a package we cannot patch stays untimed
  }
  return undefined;
}

/** An ES module import of a built-in module (the loader tells us): hooked like a require. */
function moduleImported(url) {
  if (!/^node:(?:sqlite|http|https|child_process|dns|dns\/promises|dgram|net|http2)$/.test(url)) return;
  const mod = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule(url) : require(url);
  moduleLoaded(url, mod);
}

/**
 * Patches database packages the moment a CommonJS (or ES module import of a CommonJS) package is loaded.
 * For callers that do not time module loading themselves (the harness).
 */
function installLoadPatching() {
  const Module = require("node:module").Module;
  const original = Module._load;
  const hint = /(^|[\\/])(pg|mysql2|better-sqlite3)([\\/]|$)|^node:sqlite$|^(?:node:)?(?:http|https|child_process|dns|dns\/promises|dgram|net|http2)$/;
  Module._load = function load(request, parent, isMain) {
    const exported = original.apply(this, arguments); /*fa:real*/
    try {
      if (typeof request === "string" && hint.test(request)) {
        const filename = /^(?:node:)?(?:sqlite|http|https|child_process|dns|dns\/promises|dgram|net|http2)$/.test(request) ? request : Module._resolveFilename(request, parent, isMain);
        const replacement = moduleLoaded(filename, exported);
        if (replacement !== undefined && replacement !== exported) {
          const cached = Module._cache[filename];
          if (cached && cached.exports === exported) cached.exports = replacement;
          return replacement;
        }
      }
    } catch {
      // an unpatched package stays untimed
    }
    return exported;
  };
}

/** Hooks fetch, http and https, and with `files` / `processes` also fs and child_process. Call once, early. */
function patchBuiltins(options) {
  patchFetch();
  // Only time explicit promise waits while profiling. Callback timers can
  // schedule unrelated work and do not imply that their caller is blocked.
  if (options && options.timers && sinks.io) {
    const timers = require("node:timers/promises");
    if (hookMethod(timers, "setTimeout", (_self, args) => ({
      kind: "sleep", key: "timers/promises.setTimeout", fp: typeof args[0] === "number" ? String(args[0]) : undefined
    }))) require("node:module").syncBuiltinESMExports();
  }
  // http, https and child_process are hooked when the program first loads them (see moduleLoaded)
  lazyBuiltins.enabled.http = true;
  lazyBuiltins.enabled.https = true;
  lazyBuiltins.enabled.child_process = !!(options && options.processes);
  if (options && options.files) patchFs(options.displayPath, !!options.mutators);
  for (const name of ["http", "https", "child_process"]) {
    // already loaded by someone else before the probe started (for example by a preloaded module)
    const loaded = typeof process.getBuiltinModule === "function" && lazyBuiltins.enabled[name] ? alreadyLoaded(name) : null;
    if (loaded) moduleLoaded(`node:${name}`, loaded);
  }
}

/** A built-in module only when it is already in memory (loading it just to look would defeat the point). */
function alreadyLoaded(name) {
  try {
    const Module = require("node:module");
    return Module.isBuiltin && process.moduleLoadList && process.moduleLoadList.includes(`NativeModule ${name}`) ? process.getBuiltinModule(name) : null;
  } catch {
    return null;
  }
}

module.exports = {
  configure,
  close,
  listWrites,
  moduleLoaded,
  moduleImported,
  installLoadPatching,
  guardExtensions,
  patchBuiltins,
  loading,
  normalizeSql,
  httpKey,
  digestOf,
  sqlClass,
  hookMethod,
  patchNodeSqlite,
  patchBetterSqlite,
  patchPg,
  patchMysql2,
  patchFetch,
  patchHttpModule,
  patchFs,
  patchChildProcess,
  setRoot: (root) => closed.setRoot(root),
};
