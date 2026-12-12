// fast-anything: the closed outside world of the harness (fa_core::protocol, "the outside world is closed").
//
// A call in the harness never really reaches a server, a database file, a program or a file outside the
// temporary folder. What it asks for is refused: nothing happens, the refusal is written down (it ends in
// the reply as `effects_ok: false` and a `refused` line) and the code gets the error a closed door gives,
// the way the real API gives errors (thrown, rejected, or an 'error' event):
//   - ECONNREFUSED for the network (sockets, datagrams, name lookups) and for database servers;
//   - EACCES for a program that is started and for a file that is written outside the temporary folder;
//   - "unable to open database file" for an sqlite file (see outside.cjs).
// Questions that have a recorded answer in the case are answered before they get here (outside.cjs).
// Reading files and the environment is always allowed, and so is everything under os.tmpdir().
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");
const { fileURLToPath } = require("node:url");

const RT_DIR = __dirname.replace(/\\/g, "/");

const state = { fx: null, shown: (p) => String(p), temp: [], installed: false, root: null, refusals: 0 };

const errnoFor = (code) => {
  for (const [errno, [name]] of util.getSystemErrorMap()) if (name === code) return errno;
  return undefined;
};

// ------------------------------------------------------------------ the world, and where it ends

const fold = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);

/** The folders that count as temporary: os.tmpdir() as written and with its links resolved. */
function tempFolders() {
  const out = new Set();
  for (const base of [os.tmpdir()]) {
    out.add(fold(path.resolve(base)));
    try {
      out.add(fold(fs.realpathSync.native(base)));
    } catch {
      // a temporary folder that does not exist (yet) is only known by its name
    }
  }
  return [...out];
}

/** The text of a path argument (a string, a Buffer or a file: URL), or null when it is a file descriptor or anything else. */
function pathText(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString();
  if (value instanceof URL) {
    try {
      return fileURLToPath(value);
    } catch {
      return null;
    }
  }
  return null;
}

/** Tells which folder is the project's: it is never a temporary place, even when it sits under the temporary folder (a checkout in /tmp). */
function setRoot(root) {
  state.root = null;
  if (!root) return;
  // Both spellings count: on macOS the temporary folder is reached through a link (/var is /private/var),
  // and a program names its files by the resolved one.
  const written = path.resolve(String(root));
  state.root = [fold(written)];
  try {
    const real = fold(fs.realpathSync.native(written));
    if (real !== state.root[0]) state.root.push(real);
  } catch {
    // a root that is not there is only known by its name
  }
}

const inside = (candidate, base) => candidate === base || candidate.startsWith(base.endsWith(path.sep) ? base : base + path.sep);

/** Whether `target` is inside the temporary folder: the only place a harness may write files. The project's own folder is not. */
function isTemp(target) {
  const text = pathText(target);
  if (text === null) return true;
  if (state.temp.length === 0) state.temp = tempFolders();
  const abs = fold(path.resolve(text));
  const ours = (candidate) => state.root !== null && state.root.some((root) => inside(candidate, root));
  if (ours(abs)) return false;
  let real = abs;
  try {
    real = fold(fs.realpathSync.native(path.dirname(path.resolve(text))) + path.sep + path.basename(abs));
  } catch {
    // the folder does not exist: the written name is judged as it stands
  }
  if (ours(real)) return false;
  return state.temp.some((base) => [abs, real].some((candidate) => inside(candidate, base)));
}

/** What an sqlite open is: `memory` (private by nature), `scratch` (a file in the temporary folder), `foreign` (anything else). */
function sqliteTarget(value) {
  const text = pathText(value);
  if (text === null) return "scratch"; // not a path: the real constructor says what is wrong
  if (text === "" || text === ":memory:" || /^file::memory:/i.test(text)) return "memory";
  if (/^file:/i.test(text)) {
    try {
      return isTemp(fileURLToPath(new URL(text))) ? "scratch" : "foreign";
    } catch {
      return "foreign";
    }
  }
  return isTemp(text) ? "scratch" : "foreign";
}

// ------------------------------------------------------------------ the errors a closed door gives

/** `connect ECONNREFUSED host:port`, with the fields node gives it. */
function connectRefused(host, port, socketPath) {
  const address = socketPath || host || "127.0.0.1";
  const err = new Error(socketPath ? `connect ECONNREFUSED ${address}` : `connect ECONNREFUSED ${address}:${port}`);
  err.errno = errnoFor("ECONNREFUSED");
  err.code = "ECONNREFUSED";
  err.syscall = "connect";
  err.address = address;
  if (!socketPath && port !== undefined) err.port = Number(port);
  return err;
}

/** `EACCES: permission denied, open 'path'`. */
function accessDenied(syscall, target, dest) {
  const err = new Error(`EACCES: permission denied, ${syscall} '${target}'${dest === undefined ? "" : ` -> '${dest}'`}`);
  err.errno = errnoFor("EACCES");
  err.code = "EACCES";
  err.syscall = syscall;
  err.path = target;
  if (dest !== undefined) err.dest = dest;
  return err;
}

/** The error of a program that may not be started (`spawn node EACCES`). */
function spawnDenied(file, args, sync) {
  const syscall = `${sync ? "spawnSync" : "spawn"} ${file}`;
  const err = new Error(`${syscall} EACCES`);
  err.errno = errnoFor("EACCES");
  err.code = "EACCES";
  err.syscall = syscall;
  err.path = file;
  err.spawnargs = (args || []).map(String);
  return err;
}

/** What node:sqlite says when a database file cannot be opened. */
function sqliteOpenError(label) {
  if (label === "better-sqlite3") {
    const err = new Error("unable to open database file");
    err.name = "SqliteError";
    err.code = "SQLITE_CANTOPEN";
    return err;
  }
  const err = new Error("unable to open database file");
  err.code = "ERR_SQLITE_ERROR";
  err.errcode = 14;
  err.errstr = "unable to open database file";
  return err;
}

// ------------------------------------------------------------------ asking and refusing

/** The closed-world context of whatever runs now, or null (nothing is closed outside the harness). */
function active() {
  const fx = state.fx;
  if (!fx) return null;
  const ctx = fx.context();
  return ctx && ctx.closed ? ctx : null;
}

/** Writes the refusal down; false when nothing is closed here. */
function refuse(kind, key) {
  const ctx = active();
  if (!ctx) return false;
  state.refusals++;
  state.fx.refuse(ctx, kind, key);
  return true;
}

/** Whether node itself (not the program or a package) is asking: a server that listens on a name looks it up. */
function askedByNode() {
  const holder = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 8;
  Error.captureStackTrace(holder, askedByNode);
  Error.stackTraceLimit = limit;
  for (const line of String(holder.stack).split("\n").slice(1)) {
    const text = line.replace(/\\/g, "/");
    if (text.includes(RT_DIR)) continue;
    return /\(node:|\bat node:/.test(text);
  }
  return false;
}

/** The kind of a refused connection, from who asked: a database driver, an HTTP package, or something else. */
function kindOfSocket() {
  const holder = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  Error.captureStackTrace(holder, kindOfSocket);
  Error.stackTraceLimit = limit;
  const text = String(holder.stack).replace(/\\/g, "/");
  if (/\/node_modules\/(?:pg|pg-pool|mysql2?|tedious|mariadb|oracledb|mssql|cassandra-driver)\//.test(text)) return "sql";
  if (/\/node_modules\/(?:undici|axios|got|node-fetch|superagent|needle|request)\//.test(text) || /node:internal\/deps\/undici|node:_http_client/.test(text)) return "http";
  return "other";
}

/** Delivers an error the way the API does: a callback if the call has one, otherwise `fallback()`. */
function toCallback(args, err) {
  for (let i = args.length - 1; i >= 0; i--) {
    if (typeof args[i] === "function") {
      process.nextTick(args[i], err);
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ sockets, datagrams, names

function targetOfConnect(args) {
  let [a, b] = args;
  if (Array.isArray(a)) [a, b] = a; // node's own normalised form
  if (a && typeof a === "object") {
    if (a.path) return { socketPath: String(a.path) };
    return { host: a.host || a.hostname || "localhost", port: a.port };
  }
  if (typeof a === "string" && !/^\d+$/.test(a)) return { socketPath: a };
  return { host: typeof b === "string" ? b : "localhost", port: a };
}

function patchNet(net) {
  const Socket = net && net.Socket;
  if (!Socket || Socket.prototype.connect.__faClosed) return;
  const real = Socket.prototype.connect;
  const connect = function connect(...args) {
    const ctx = active();
    if (!ctx) return real.apply(this, args);
    const target = targetOfConnect(args);
    const where = target.socketPath || `${target.host}:${target.port}`;
    refuse(kindOfSocket(), `connect ${where}`);
    const err = connectRefused(target.host, target.port, target.socketPath);
    const listener = args.find((x) => typeof x === "function");
    if (listener) this.once("connect", listener);
    this.connecting = true;
    process.nextTick(() => this.destroy(err));
    return this;
  };
  Object.defineProperty(connect, "name", { value: "connect" });
  connect.__faClosed = true;
  Socket.prototype.connect = connect;
}

/**
 * http2 wraps the socket that is still connecting in a stream of its own, and the session then says 'connect' before
 * the refusal reaches it. A session whose connection was refused never says it: its 'error' comes alone, as it does
 * when nobody listens.
 */
function patchHttp2(http2) {
  const real = http2 && http2.connect;
  if (typeof real !== "function" || real.__faClosed) return;
  const connect = function connect(...args) {
    const ctx = active();
    if (!ctx) return real.apply(this, args);
    const before = state.refusals;
    const session = real.apply(this, args);
    if (state.refusals !== before && session && typeof session.emit === "function") {
      const emit = session.emit;
      session.emit = function (name, ...rest) {
        return name === "connect" ? false : emit.call(this, name, ...rest);
      };
    }
    return session;
  };
  Object.defineProperty(connect, "name", { value: "connect" });
  connect.__faClosed = true;
  try {
    http2.connect = connect;
  } catch {
    // stays as it is
  }
}

function patchDgram(dgram) {
  const Socket = dgram && dgram.Socket;
  if (!Socket) return;
  for (const name of ["send", "connect"]) {
    const real = Socket.prototype[name];
    if (typeof real !== "function" || real.__faClosed) continue;
    const wrapped = function (...args) {
      if (!active()) return real.apply(this, args);
      const rest = name === "send" ? args.slice(1) : args;
      const port = [...rest].reverse().find((x) => typeof x === "number");
      const host = rest.find((x) => typeof x === "string") || "127.0.0.1";
      refuse("other", `${name} ${host}:${port}`);
      const err = connectRefused(host, port);
      err.syscall = name === "connect" ? "connect" : "send";
      err.message = err.message.replace("connect", err.syscall);
      if (!toCallback(args, err)) process.nextTick(() => this.emit("error", err));
      return undefined;
    };
    Object.defineProperty(wrapped, "name", { value: name });
    wrapped.__faClosed = true;
    Socket.prototype[name] = wrapped;
  }
}

const DNS_CALLBACKS = ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"];

function dnsError(name, host) {
  const syscall = name === "lookup" ? "getaddrinfo" : name === "reverse" ? "getHostByAddr" : `query${name.replace(/^resolve/, "") || "A"}`;
  const err = new Error(`${syscall} ECONNREFUSED ${host}`);
  err.errno = errnoFor("ECONNREFUSED");
  err.code = "ECONNREFUSED";
  err.syscall = syscall;
  err.hostname = host;
  return err;
}

function patchDns(dns) {
  if (!dns) return;
  const guard = (owner, name, promised) => {
    const real = owner[name];
    if (typeof real !== "function" || real.__faClosed) return;
    const wrapped = function (...args) {
      if (!active() || askedByNode()) return real.apply(this, args);
      const host = String(args[0]);
      refuse("other", `dns ${host}`);
      const err = dnsError(name, host);
      if (promised) return Promise.reject(err);
      if (!toCallback(args, err)) throw err;
      return undefined;
    };
    Object.defineProperty(wrapped, "name", { value: name });
    wrapped.__faClosed = true;
    try {
      owner[name] = wrapped;
    } catch {
      // a name that cannot be replaced stays real
    }
  };
  for (const name of DNS_CALLBACKS) guard(dns, name, false);
  if (dns.promises) for (const name of DNS_CALLBACKS) guard(dns.promises, name, true);
  for (const R of [dns.Resolver, dns.promises && dns.promises.Resolver]) {
    if (!R || !R.prototype) continue;
    const promised = R === (dns.promises && dns.promises.Resolver);
    for (const name of DNS_CALLBACKS.filter((n) => n !== "lookup" && n !== "lookupService")) guard(R.prototype, name, promised);
  }
}

// ------------------------------------------------------------------ programs

const commandText = (file, args) => [String(file), ...(Array.isArray(args) ? args : []).map(String)].join(" ").replace(/\s+/g, " ").trim();

/** The name a refused program is written down under: node's own path is just `node`. */
function programKey(file, args) {
  const program = String(file) === process.execPath ? "node" : String(file);
  return commandText(program, args);
}

function patchChildProcess(cp) {
  if (!cp || cp.__faClosed) return;
  const { ChildProcess } = cp;
  const UV_EACCES = errnoFor("EACCES");
  let userKey = null; // the command as the program wrote it, set around a call that starts a program
  if (ChildProcess && ChildProcess.prototype && !ChildProcess.prototype.spawn.__faClosed) {
    const realSpawn = ChildProcess.prototype.spawn;
    const spawn = function spawn(options) {
      if (!active()) return realSpawn.call(this, options);
      const file = options && options.file !== undefined ? options.file : "";
      refuse("subprocess", userKey || programKey(file, Array.isArray(options && options.args) ? options.args.slice(1) : []));
      const handle = this._handle;
      // the handle answers "not allowed" the way the system does: node then sends the 'error' event itself
      handle.spawn = function spawnDenied() {
        handle.pid = 0;
        return UV_EACCES;
      };
      return realSpawn.call(this, options);
    };
    spawn.__faClosed = true;
    ChildProcess.prototype.spawn = spawn;
  }
  const keyOf = {
    exec: (a) => commandText(a[0], []),
    execFile: (a) => programKey(a[0], Array.isArray(a[1]) ? a[1] : []),
    spawn: (a) => programKey(a[0], Array.isArray(a[1]) ? a[1] : []),
    fork: (a) => programKey("node", [a[0], ...(Array.isArray(a[1]) ? a[1] : [])]),
  };
  for (const name of Object.keys(keyOf)) {
    const real = cp[name];
    if (typeof real !== "function" || real.__faClosed) continue;
    const wrapped = function (...args) {
      const before = userKey;
      try {
        userKey = keyOf[name](args);
      } catch {
        userKey = null;
      }
      try {
        return real.apply(this, args);
      } finally {
        userKey = before;
      }
    };
    Object.defineProperty(wrapped, "name", { value: name });
    wrapped.__faClosed = true;
    cp[name] = wrapped;
  }
  // the synchronous forms never touch a handle: the answer is built here, like node builds it
  const syncFile = { spawnSync: (a) => [a[0], Array.isArray(a[1]) ? a[1] : []], execFileSync: (a) => [a[0], Array.isArray(a[1]) ? a[1] : []], execSync: (a) => [String(a[0]), []] };
  for (const name of Object.keys(syncFile)) {
    const real = cp[name];
    if (typeof real !== "function" || real.__faClosed) continue;
    const wrapped = function (...args) {
      if (!active()) return real.apply(this, args);
      const [file, list] = syncFile[name](args);
      refuse("subprocess", name === "execSync" ? commandText(file, []) : programKey(file, list));
      const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
      const err = spawnDenied(name === "execSync" ? shell : String(file), name === "execSync" ? [] : list, true);
      if (name === "spawnSync") return { error: err, status: null, signal: null, output: null, pid: 0, stdout: null, stderr: null };
      err.status = null;
      err.signal = null;
      err.output = null;
      err.pid = 0;
      err.stdout = null;
      err.stderr = null;
      throw err;
    };
    Object.defineProperty(wrapped, "name", { value: name });
    wrapped.__faClosed = true;
    cp[name] = wrapped;
  }
  cp.__faClosed = true;
}

// ------------------------------------------------------------------ files

const WRITES_FIRST = ["writeFile", "appendFile", "truncate", "mkdir", "rmdir", "rm", "unlink", "chmod", "chown", "lchmod", "lchown", "utimes", "lutimes", "mkdtemp"];
const WRITES_SECOND = ["symlink", "link", "copyFile", "cp"];

/** Whether open flags (a string like "w+", or a number) can change a file. */
function writesFlags(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === "number") {
    const c = fs.constants;
    return (flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_APPEND | c.O_TRUNC)) !== 0;
  }
  return /[wa+]/.test(String(flags));
}

/** The outside path (and the system call's name) an fs call would change, or null when it is allowed. */
function pickWrite(name, args) {
  const base = name.replace(/Sync$/, "");
  const first = pathText(args[0]);
  const outside = (value) => {
    const text = pathText(value);
    return text !== null && !isTemp(text) ? text : null;
  };
  if (WRITES_FIRST.includes(base)) {
    const bad = outside(args[0]);
    return bad === null ? null : { target: bad, syscall: base === "writeFile" || base === "appendFile" ? "open" : base };
  }
  if (WRITES_SECOND.includes(base)) {
    const bad = outside(args[1]);
    return bad === null ? null : { target: bad, syscall: base === "copyFile" ? "copyfile" : base === "cp" ? "cp" : base };
  }
  if (base === "rename") {
    const from = outside(args[0]);
    const to = outside(args[1]);
    if (from === null && to === null) return null;
    return { target: pathText(args[0]), dest: pathText(args[1]), syscall: "rename", shown: from !== null ? from : to };
  }
  if (base === "open") {
    const flags = args[1];
    if (first === null || !writesFlags(flags === undefined ? "r" : typeof flags === "function" ? "r" : flags)) return null;
    const bad = outside(args[0]);
    return bad === null ? null : { target: bad, syscall: "open" };
  }
  return null;
}

function patchFs(fsModule) {
  const refusedWrite = (name, args) => {
    const picked = pickWrite(name, args);
    if (!picked) return null;
    refuse("file-write", state.shown(picked.shown || picked.target));
    return accessDenied(picked.syscall, picked.target, picked.dest);
  };
  const names = [...WRITES_FIRST, ...WRITES_SECOND, "rename", "open"];
  const wrapOne = (owner, name, mode) => {
    const real = owner[name];
    if (typeof real !== "function" || real.__faClosed) return;
    const wrapped = function (...args) {
      if (!active()) return real.apply(this, args);
      const err = refusedWrite(name, args);
      if (!err) return real.apply(this, args);
      if (mode === "sync") throw err;
      if (mode === "promise") return Promise.reject(err);
      if (toCallback(args, err)) return undefined;
      throw err;
    };
    Object.defineProperty(wrapped, "name", { value: real.name });
    Object.defineProperty(wrapped, "length", { value: real.length });
    wrapped.__faClosed = true;
    try {
      owner[name] = wrapped;
    } catch {
      // stays as it is
    }
  };
  for (const name of names) {
    wrapOne(fsModule, name, "callback");
    wrapOne(fsModule, `${name}Sync`, "sync");
    if (fsModule.promises) wrapOne(fsModule.promises, name, "promise");
  }
  const realStream = fsModule.createWriteStream;
  if (typeof realStream === "function" && !realStream.__faClosed) {
    const createWriteStream = function createWriteStream(target, options) {
      const text = pathText(target);
      const opts = typeof options === "string" ? { encoding: options } : { ...(options || {}) };
      if (!active() || text === null || isTemp(text) || opts.fd !== undefined) return realStream.call(this, target, options);
      refuse("file-write", state.shown(text));
      const err = accessDenied("open", text);
      // the stream opens its file through `fs.open`: a door that is closed answers there, as the system would
      opts.fs = {
        ...(opts.fs || {}),
        open: (_p, _f, _m, cb) => process.nextTick(cb, err),
        write: (_fd, _b, _o, _l, _pos, cb) => process.nextTick(cb, err),
        writev: (_fd, _c, _pos, cb) => process.nextTick(cb, err),
        close: (_fd, cb) => process.nextTick(cb, null),
      };
      return realStream.call(this, target, opts);
    };
    createWriteStream.__faClosed = true;
    fsModule.createWriteStream = createWriteStream;
  }
}

// ------------------------------------------------------------------ one door

/**
 * Closes the outside of this thread. `fx` is effects.cjs (the active context), `shown(path)` how a path is
 * written in a refusal. Sockets and files are closed at once; the other built-in modules when they are loaded
 * (see patchModule).
 */
function install(fx, shown, root) {
  if (state.installed) return;
  state.installed = true;
  state.fx = fx;
  if (shown) state.shown = shown;
  if (root) setRoot(root);
  state.temp = tempFolders();
  patchFs(fs);
  patchNet(require("node:net"));
  for (const name of ["dns", "dgram", "child_process", "http2"]) {
    const loaded = alreadyLoaded(name);
    if (loaded) patchModule(name, loaded);
  }
  syncNamedImports();
}

/** `import { writeFile } from "node:fs"` sees the replaced functions only after node is told to look again. */
function syncNamedImports() {
  try {
    require("node:module").syncBuiltinESMExports();
  } catch {
    // an older node: named imports keep the functions they were given when they were made
  }
}

/** A built-in module that is in memory already (loading it just to close it would cost every harness a few milliseconds). */
function alreadyLoaded(name) {
  try {
    return process.moduleLoadList && process.moduleLoadList.includes(`NativeModule ${name}`) && typeof process.getBuiltinModule === "function" ? process.getBuiltinModule(name) : null;
  } catch {
    return null;
  }
}

/** Closes a built-in module the moment the program first loads it. */
function patchModule(name, exported) {
  if (!state.installed || !exported) return;
  if (name === "child_process") patchChildProcess(exported);
  else if (name === "dns") patchDns(exported);
  else if (name === "dgram") patchDgram(exported);
  else if (name === "http2") patchHttp2(exported);
  else if (name === "net") patchNet(exported);
  syncNamedImports();
}

/** How a path is written in a refusal (relative to the project). */
function shown(value) {
  const text = pathText(value);
  return text === null ? String(value) : state.shown(text);
}

module.exports = {
  shown,
  install,
  patchModule,
  patchNet,
  isTemp,
  setRoot,
  sqliteTarget,
  sqliteOpenError,
  connectRefused,
  accessDenied,
  refuse,
  active,
  kindOfSocket,
};
