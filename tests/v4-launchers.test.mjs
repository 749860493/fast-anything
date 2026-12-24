import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

// The LLVM launcher must look where the toolchains are installed: target/toolchains.
test(
  'the LLVM launcher puts the installed LLVM-MinGW folder on PATH',
  { skip: process.platform === 'win32' ? false : 'Requires Windows cmd.exe' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'fa launcher '));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    copyFileSync(resolve('fast-anything-llvm.cmd'), join(dir, 'fast-anything-llvm.cmd'));
    const bin = join(dir, 'target', 'toolchains', 'llvm-mingw-20261202-ucrt-x86_64', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'clang++.exe'), '');
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'cli.js'), "console.log(process.env.PATH.split(';')[0]);\n");
    const run = spawnSync('cmd.exe', ['/d', '/q', '/c', join(dir, 'fast-anything-llvm.cmd')], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim().toLowerCase(), bin.toLowerCase());
  },
);
