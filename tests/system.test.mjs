import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeTool, tools } from '../dist/system.js';
import { git } from '../dist/workspace.js';
import { executableLookup } from '../dist/toolchains.js';

const temp = mkdtempSync(join(tmpdir(), 'FA v3 system-'));
test.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 4 }));
const dir = (name) => (mkdirSync(join(temp, name), { recursive: true }), join(temp, name));
const win = (name, env, spawn) => probeTool(name, { platform: 'win32', env, spawn });

test('port plans check built-in compilers and only look up project-defined tools', () => {
  const folder = dir('port-tools');
  const prev = process.env.PATH;
  const windows = process.platform === 'win32';
  for (const name of ['javac', 'custom-compiler']) {
    const file = join(folder, name + (windows ? '.cmd' : ''));
    writeFileSync(file, windows ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n');
    chmodSync(file, 0o755);
  }
  try {
    process.env.PATH = folder;
    assert.equal(executableLookup()('javac'), true);
    const checked = executableLookup(undefined, true);
    assert.equal(checked('javac'), false);
    assert.equal(checked('custom-compiler'), true);
    process.env.PATH = '.';
    assert.equal(executableLookup()('javac'), false);
  } finally {
    if (prev === undefined) delete process.env.PATH;
    else process.env.PATH = prev;
  }
});

test('Windows probeTool runs .cmd/.bat shims via cmd.exe and respects PATH/PATHEXT order', () => {
  const [shims, later] = [dir('shims (x86) & FA v3 è'), dir('later')];
  const [juliaCmd, luaBat, goCmd] = ['julia.cmd', 'lua.bat', 'go.cmd'].map((f) => join(shims, f));
  const rubyExe = join(later, 'ruby.exe');
  for (const f of [juliaCmd, luaBat, goCmd, join(later, 'julia.exe'), rubyExe, join(later, 'ruby.cmd')])
    writeFileSync(f, '@echo ok\r\n');
  const calls = [];
  const spawn = (c, a, o) => {
    calls.push([c, a, o.windowsVerbatimArguments, o.shell]);
    if (a.at(-1)?.includes(luaBat)) return { status: 0, stdout: '\r\n', stderr: 'Lua 5.4.7\r\n' };
    return c === 'nvcc'
      ? { status: null, error: new Error('ENOENT') }
      : { status: 0, stdout: 'ok 1.0\r\n' };
  };
  const cmd = 'C:\\Windows\\cmd.exe';
  const env = { Path: `"${shims}";;${later}`, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: cmd };
  // a tool that is not on PATH is never started by name: Windows would look in the project first
  const got = ['julia', 'lua', 'go', 'ruby', 'nvcc'].map((t) => win(t, env, spawn));
  assert.deepEqual(got, ['ok 1.0', 'Lua 5.4.7', 'ok 1.0', 'ok 1.0', null]);
  const cArgs = (p, f) => ['/d', '/v:off', '/s', '/c', `""${p}" ${f}"`];
  assert.deepEqual(calls, [
    [cmd, cArgs(juliaCmd, '--version'), true, undefined],
    [cmd, cArgs(luaBat, '-v'), true, undefined],
    [cmd, cArgs(goCmd, 'version'), true, undefined],
    [rubyExe, ['--version'], undefined, undefined],
  ]);
});

test('probeTool blocks unsafe input, handles errors/ComSpec fallback, and avoids cmd.exe on POSIX', () => {
  const hits = [];
  const track = (c, _a, o) => (hits.push(c + ':' + String(o.shell)), { status: 0, stdout: 'ok\n' });
  const bad = 'julia & calc,julia|whoami,../julia,a;b,foo%TEMP%,-v,a..b,julia.,'.split(',');
  assert.ok(bad.every((b) => win(b, { PATH: temp }, track) === null));
  const pct = dir('bad%TEMP%dir');
  writeFileSync(join(pct, 'julia.cmd'), '@echo no\r\n');
  assert.equal(win('julia', { PATH: pct }, track), null);
  assert.equal(hits.length, 0);
  const ok = dir('ok-shim');
  writeFileSync(join(ok, 'julia.cmd'), '@echo julia 1.11.0\r\n');
  assert.equal(win('julia', { PATH: ok, ComSpec: 'C:\\powershell.exe' }, track), 'ok');
  const failWith = (res) => win('julia', { PATH: ok }, () => res);
  assert.equal(failWith({ status: 1 }), null);
  assert.equal(failWith({ status: null, error: new Error('ETIMEDOUT') }), null);
  assert.equal(probeTool('julia', { platform: 'darwin', env: { PATH: ok }, spawn: track }), 'ok');
  assert.deepEqual(hits, ['cmd.exe:undefined', 'julia:undefined']);
});

test('tools(true) detects a real tool placed on PATH on the current platform', () => {
  const [binDir, prev, isWin] = [dir('real-path (x86)'), process.env.PATH, process.platform === 'win32'];
  try {
    if (isWin) {
      writeFileSync(join(binDir, 'julia.cmd'), '@echo julia version 1.11.0\r\n');
      writeFileSync(join(binDir, 'lua.bat'), '@echo Lua 5.4.7\r\n');
    } else {
      writeFileSync(join(binDir, 'julia'), '#!/bin/sh\necho "julia version 1.11.0"\n');
      chmodSync(join(binDir, 'julia'), 0o755);
    }
    process.env.PATH = `${binDir}${isWin ? ';' : ':'}${prev ?? ''}`;
    const found = tools(true);
    assert.equal(found.julia, 'julia version 1.11.0');
    if (isWin) assert.equal(found.lua, 'Lua 5.4.7');
  } finally {
    if (prev === undefined) delete process.env.PATH;
    else process.env.PATH = prev;
  }
});

test(
  'a git.exe inside the project is never the git that runs',
  { skip: process.platform !== 'win32' },
  () => {
    const project = dir('planted');
    copyFileSync(process.execPath, join(project, 'git.exe'));
    const before = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      assert.match(git(project, ['--version']), /^git version/);
    } finally {
      if (before !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = before;
    }
  },
);
