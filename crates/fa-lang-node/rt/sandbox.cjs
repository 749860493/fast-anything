// fast-anything: two guards for the code the harness runs.
//  - guardChannel(): the harness answers on the real stdout (fd 1). Code that writes to fd 1 on its own
//    (fs.writeSync(1, ...), a child process started with stdio "inherit") would put text into the answers,
//    so those writes are sent to stderr instead.
//  - block(): used only while edge cases are derived (FAST_PROBE_EDGE_SANDBOX=1). The original function is asked
//    about invented inputs; it must not write files, start programs or reach the network while it answers.
//    A blocked call throws, so the case is dropped like any input the function rejects.
"use strict";

const fs = require("node:fs");

const refuse = (what) => {
  throw new Error(`fast-anything: ${what} is not allowed while edge cases are derived`);
};

/** Sends writes to fd 1 from user code to fd 2, and children that would inherit fd 1 to fd 2. */
function guardChannel() {
  const toErr = (fd) => (fd === 1 ? 2 : fd);
  for (const name of ["writeSync", "write", "writevSync", "writev"]) {
    const real = fs[name];
    if (typeof real !== "function") continue;
    fs[name] = function (fd, ...rest) {
      return real.call(this, toErr(fd), ...rest);
    };
  }
  const cp = require("node:child_process");
  const fixStdio = (options) => {
    if (options === null || typeof options !== "object") return options;
    const { stdio } = options;
    if (stdio === "inherit") return { ...options, stdio: ["inherit", 2, 2] };
    if (Array.isArray(stdio) && (stdio[1] === "inherit" || stdio[1] === 1)) {
      const copy = stdio.slice();
      copy[1] = 2;
      if (copy[2] === "inherit") copy[2] = 2;
      return { ...options, stdio: copy };
    }
    return options;
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const real = cp[name];
    if (typeof real !== "function") continue;
    cp[name] = function (file, args, options, ...rest) {
      if (Array.isArray(args)) return real.call(this, file, args, fixStdio(options), ...rest);
      return real.call(this, file, fixStdio(args), options, ...rest);
    };
  }
  for (const name of ["exec", "execSync"]) {
    const real = cp[name];
    if (typeof real !== "function") continue;
    cp[name] = function (command, options, ...rest) {
      return real.call(this, command, fixStdio(options), ...rest);
    };
  }
}

const WRITE_FLAGS = /[wa+]/;

/** Makes writing files, starting programs and opening sockets throw. */
function block() {
  const fsNames = [
    "writeFile", "appendFile", "mkdir", "mkdtemp", "rm", "rmdir", "unlink", "rename", "copyFile", "cp", "truncate",
    "ftruncate", "symlink", "link", "chmod", "chown", "lchmod", "lchown", "utimes", "futimes", "lutimes", "createWriteStream",
    "fchmod", "fchown", "fsync", "fdatasync", "write", "writev",
  ];
  for (const name of fsNames) {
    for (const full of [name, `${name}Sync`]) {
      if (typeof fs[full] !== "function") continue;
      if ((full === "write" || full === "writeSync" || full === "writev" || full === "writevSync")) {
        const real = fs[full];
        fs[full] = function (fd, ...rest) {
          if (fd === 1 || fd === 2) return real.call(this, fd === 1 ? 2 : fd, ...rest);
          return refuse(`fs.${full}`);
        };
      } else {
        fs[full] = function () {
          return refuse(`fs.${full}`);
        };
      }
    }
  }
  const C = fs.constants;
  const WRITE_BITS = (C.O_WRONLY || 1) | (C.O_RDWR || 2) | (C.O_CREAT || 0) | (C.O_TRUNC || 0) | (C.O_APPEND || 0);
  const flagsOf = (flags) => (typeof flags === "number" ? (flags & WRITE_BITS) !== 0 : typeof flags === "string" && WRITE_FLAGS.test(flags));
  for (const name of ["open", "openSync"]) {
    const real = fs[name];
    fs[name] = function (target, flags, ...rest) {
      if (flags !== undefined && flagsOf(flags)) return refuse(`fs.${name} for writing`);
      return real.call(this, target, flags, ...rest);
    };
  }
  if (fs.promises) {
    for (const name of Object.keys(fs.promises)) {
      if (!/^(?:writeFile|appendFile|mkdir|mkdtemp|rm|rmdir|unlink|rename|copyFile|cp|truncate|symlink|link|chmod|chown|lchmod|lchown|utimes|lutimes)$/.test(name)) continue;
      fs.promises[name] = async function () {
        return refuse(`fs.promises.${name}`);
      };
    }
    const realOpen = fs.promises.open;
    fs.promises.open = async function (target, flags, ...rest) {
      if (flags !== undefined && flagsOf(flags)) return refuse("fs.promises.open for writing");
      return realOpen.call(this, target, flags, ...rest);
    };
  }
  const cp = require("node:child_process");
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    cp[name] = function () {
      return refuse(`child_process.${name}`);
    };
  }
  const net = require("node:net");
  net.Socket.prototype.connect = function () {
    return refuse("opening a network connection");
  };
  net.Server.prototype.listen = function () {
    return refuse("listening on a port");
  };
  const dgram = require("node:dgram");
  dgram.Socket.prototype.send = function () {
    return refuse("sending a datagram");
  };
  globalThis.fetch = async function fetch() {
    return refuse("fetch");
  };
  process.kill = function () {
    return refuse("process.kill");
  };
}

module.exports = { guardChannel, block };
