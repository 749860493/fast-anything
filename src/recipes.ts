import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Attempt, Rewrite, SymbolRef } from './model.js';
import { indexedCollection } from './collections.js';
import { safe } from './workspace.js';

// Resolve the exact measured rule again on the candidate copy.
async function selectedEdit(text: string, focus: SymbolRef, rule: Rewrite, tree: string) {
  if (rule.id === 'cuda-buffer' && /\.cu$/i.test(focus.file)) {
    const { cudaSavings } = await import('./cuda.js');
    const change = cudaSavings(text);
    if (change?.rule.line === rule.line) return change.source;
    return;
  }
  if (/^(rust|go)-index-membership-(filter|count)$/.test(rule.id)) {
    const { collectionRule } = await import('./calls/collection-rules.js');
    const change = collectionRule(text, focus);
    if (change?.rule.id === rule.id && change.rule.line === rule.line) return change.source;
    return;
  }
  if (rule.id === 'sql-membership' && focus.file.toLowerCase().endsWith('.sql')) {
    const { sqlMembership } = await import('./sql.js');
    const change = sqlMembership(text);
    if (change?.rule.line === rule.line) return change.source;
    return;
  }
  if (focus.file.endsWith('.py')) {
    const { transformPython } = await import('./python/index.js');
    return transformPython(text, focus, rule);
  }
  if (!/\.[cm]?[jt]sx?$/i.test(focus.file)) return;
  if (rule.id === 'sqlite-index' && focus.name === '[workload]') {
    const { rewriteService } = await import('./service/sqlite.js');
    return rewriteService(text, rule);
  }
  const { transform } = await import('./ts/rewrites.js');
  return transform(text, focus, rule, tree)?.source;
}

export async function recipe(tree: string, a: Attempt): Promise<boolean> {
  if (a.additional?.length || a.choice.rewrite) {
    const changes = [{ focus: a.focus, rewrite: a.choice.rewrite }, ...(a.additional ?? [])];
    if (a.choice.kind !== 'local') return false;
    const edits = new Map<string, string>();
    // Work from the bottom of each file, preserving line references above an edit.
    for (const change of changes.toSorted((x, y) => y.focus.line - x.focus.line)) {
      const file = safe(tree, change.focus.file);
      if (!change.rewrite) return false;
      const result = await selectedEdit(
        edits.get(file) ?? readFileSync(file, 'utf8'),
        change.focus,
        change.rewrite,
        tree,
      );
      if (!result) return false;
      edits.set(file, result);
    }
    for (const [file, text] of edits) writeFileSync(file, text);
    return true;
  }
  const path = safe(tree, a.focus.file);
  const text = readFileSync(path, 'utf8');
  const { choice: c } = a;
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    if (c.kind !== 'local' || c.strategy !== 'algorithm') return false;
    const { transform } = await import('./ts/rewrites.js');
    const result = transform(text, a.focus, c.rewrite, tree);
    if (!result) return false;
    a.choice = { ...c, rewrite: result.rule, reason: result.rule.reason };
    writeFileSync(path, result.source);
    return true;
  }
  if (c.strategy === 'algorithm') {
    const result = indexedCollection(text, a);
    if (result) {
      writeFileSync(path, result);
      return true;
    }
  }
  const loop =
    /^def (\w+)\(n\):\r?\n    total = 0\r?\n    for i in range\(n\):\r?\n        total \+= i \* i\r?\n    return total(?=\r?\n|$)/gm;
  const match = [...text.matchAll(loop)]
    .filter((m) => m[1] === a.focus.name)
    .toSorted(
      (x, y) =>
        Math.abs(text.slice(0, x.index).split('\n').length - a.focus.line) -
        Math.abs(text.slice(0, y.index).split('\n').length - a.focus.line),
    )[0];
  if (!a.focus.file.endsWith('.py') || !match) return false;
  const edit = (body: string) =>
    text.slice(0, match.index) + body + text.slice(match.index + match[0].length);
  if (c.strategy === 'algorithm') {
    writeFileSync(
      path,
      edit(`def ${a.focus.name}(n):
    if type(n) is int:
        return n * (n - 1) * (2 * n - 1) // 6 if n > 0 else 0
    return sum(i * i for i in range(n))`),
    );
    return true;
  }
  if (c.kind !== 'port' || !c.available || a.focus.file.includes('/') || existsSync(join(tree, 'native')))
    return false;
  const spec: Record<string, [string, string, string[]]> = {
    cpp: [
      'cpp',
      `#include <stdint.h>
#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#else
#define EXPORT __attribute__((visibility("default")))
#endif
extern "C" EXPORT int64_t squares(int64_t n) {
    int64_t total = 0;
    for (int64_t i=0; i<n; ++i) total += i*i;
    return total;
}
`,
      ['-O3', '-shared', '-fPIC', 'native/squares.cpp', '-o'],
    ],
    rust: [
      'rs',
      `#[no_mangle]
pub extern "C" fn squares(n: i64) -> i64 {
    (0..n).map(|i| i * i).sum()
}
`,
      ['-O', '--crate-type=cdylib', 'native/squares.rs', '-o'],
    ],
    zig: [
      'zig',
      `export fn squares(n: i64) i64 {
    var total: i64 = 0;
    var i: i64 = 0;
    while (i < n) : (i += 1) total += i * i;
    return total;
}
`,
      ['build-lib', '-dynamic', '-O', 'ReleaseFast', 'native/squares.zig'],
    ],
  };
  const def = spec[c.language];
  if (!def) return false;
  mkdirSync(join(tree, 'native'));
  writeFileSync(join(tree, 'native', 'squares.' + def[0]), def[1]);
  writeFileSync(
    join(tree, 'native', 'build.py'),
    `"""Run from the root with python native/build.py after checkout."""
import subprocess
import sys

out = "native/squares" + (".dll" if sys.platform == "win32" else ".so")
cmd = ${JSON.stringify([c.tool, ...def[2]])}
cmd.append(${c.language === 'zig' ? '"-femit-bin=" + ' : ''}out)
if sys.platform == "win32" and "-fPIC" in cmd:
    cmd.remove("-fPIC")
subprocess.run(cmd, check=True)
`,
  );
  writeFileSync(
    path,
    edit(`def ${a.focus.name}(n):
    if type(n) is int and 0 <= n <= 3000000:
        import ctypes
        import sys
        from pathlib import Path
        lib = Path(__file__).parent / "native" / ("squares.dll" if sys.platform == "win32" else "squares.so")
        try:
            fn = ctypes.CDLL(str(lib)).squares
        except (OSError, AttributeError):
            pass
        else:
            fn.argtypes = [ctypes.c_int64]
            fn.restype = ctypes.c_int64
            return fn(n)
${match[0].split('\n').slice(1).join('\n')}`),
  );
  a.artifacts = ['native/squares' + (process.platform === 'win32' ? '.dll' : '.so')];
  a.build = ['python', 'native/build.py'];
  return true;
}
