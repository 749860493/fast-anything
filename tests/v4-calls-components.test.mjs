import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { component } from '../dist/calls/component.js';

test('component discovery preserves script context, named exports and source positions', () => {
  const text = `<!-- <script>function hidden() {}</script> -->
<template><p data-name="<script>ignored</script>">{{ count }}</p></template>
<script lang="ts">
  export function prefix(xs: readonly string[], label: string) {return label + xs.length}
</script>
<script lang="ts" setup>
  const count = (xs: Array<number>, n: number, yes: boolean) => (yes ? xs.length + n : 0)
</script>
<style>.item:before { content: '<script>ignored</script>' }</style>`;
  const found = component.discover(text, 'List.vue');
  assert.deepEqual(
    found.map((b) => [b.name, b.line, b.parameters]),
    [
      ['prefix', 4, ['strings', 'string']],
      ['count', 7, ['json', 'float', 'bool']],
    ],
  );
  assert.equal(
    component.discover(text, 'List.vue')[1].signature,
    component.discover(text.replace('const count', 'const    count'), 'List.vue')[1].signature,
  );
  for (const [i, b] of found.entries())
    for (const mode of ['record', 'replay']) {
      const code = component.instrument(text, 'List.vue', b, mode);
      assert.ok(code.includes('export function prefix'));
      assert.equal(code.slice(code.indexOf('<style>')), text.slice(text.indexOf('<style>')));
      assert.equal(
        code.slice(0, code.indexOf('<script lang')),
        text.slice(0, text.indexOf('<script lang')),
      );
      if (i === 1) assert.ok(code.includes('return ((yes ? xs.length + n : 0))'));
      assert.equal(component.instrument(code, 'List.vue', b, mode), undefined);
      assert.equal(
        component.instrument(text, 'List.vue', { ...b, signature: 'different' }, mode),
        undefined,
      );
      assert.equal(component.instrument(text, 'List.vue', { ...b, line: 80 }, mode), undefined);
    }
  const svelte = `<svelte:head><script>function hidden(){}</script></svelte:head>
<script context="module">export function sample(x){return x}</script>
<script> const rate = function (x) { "use strict"; return x*2 } </script>
{#if true}<p>{rate(4)}</p>{/if}`;
  const list = component.discover(svelte, 'List.svelte');
  assert.deepEqual(
    list.map((t) => t.name),
    ['sample', 'rate'],
  );
  assert.match(
    component.instrument(svelte, 'List.svelte', list[1], 'record'),
    /"use strict";\s*\{\s*const __faCallsGlobal/,
  );
});

test('rejects external scripts, uncertain markup, duplicate bindings and unsupported function syntax', () => {
  for (const ext of ['vue', 'svelte']) {
    const normal = 'function sample(x) { return x }';
    const wrap = (s) => '<script>' + s + '</script>';
    const other = ext === 'vue' ? '<script setup>' : '<script module>';
    for (const text of [
      '<script src="elsewhere.js">' + normal + '</script>',
      '<script lang="dart">' + normal + '</script>',
      '<script>' + normal,
      '<!-- ' + wrap(normal) + ' -->',
      '<template>' + wrap(normal) + '</template>',
      wrap(normal) + wrap(normal),
      wrap(normal) + other + normal + '</script>',
      wrap('const globalThis = {}; ' + normal),
      wrap('const __faCallsValue = 1; ' + normal),
      wrap(normal + '; sample = null;'),
      wrap('function sample(sample){return sample}'),
      wrap('function sample(x){const obj = () => this; return obj()}'),
      wrap('function sample(x){return arguments.length}'),
      wrap('function sample(x=1){return x}'),
      wrap('function sample(...args){return args}'),
      wrap('function sample({x}){return x}'),
      wrap('async function sample(x){return x}'),
      wrap('function* sample(x){yield x}'),
      wrap('const sample=async x=>x'),
      wrap('let sample=x=>x'),
      wrap('class C {sample(x){return x}}'),
      wrap('(() => {function sample(x){return x}})()'),
      wrap('const sample = function sample(x){return x}'),
      '<script lang="ts">function sample(x:string):string; function sample(x:any){return x}</script>',
      '<script lang="ts">function sample(x:number):Promise<number>{return Promise.resolve(x)}</script>',
    ])
      assert.deepEqual(component.discover(text, 'List.' + ext), [], text);
  }
});

test('instrumented TypeScript exports typecheck with strict checking and implicit returns', (t) => {
  const target = fileURLToPath(new URL('../target', import.meta.url));
  mkdirSync(target, { recursive: true });
  const cwd = mkdtempSync(join(target, 'component-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const files = [];
  for (const declaration of [
    'export function edit(xs: number[],n:number):number {xs[0]!+=n;return xs[0]!}',
    'export const edit=(xs:number[], n:number) => (xs[0]!+=n);',
    'export function edit(xs:number[]):void {xs.push(5)}',
    'export const edit = function (xs:string[]) {return xs.length};',
  ])
    for (const mode of ['record', 'replay']) {
      const tag = '<script module lang="ts">';
      const source = tag + declaration + '</script>';
      const [binding] = component.discover(source, 'App.svelte');
      const src = component.instrument(source, 'App.svelte', binding, mode).slice(tag.length, -9);
      const file = join(cwd, 'sample' + files.length + '.ts');
      files.push(file);
      writeFileSync(file, src);
    }
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      tsc,
      '--ignoreConfig',
      '--target',
      'es2024',
      '--module',
      'esnext',
      '--strict',
      '--noEmit',
      '--skipLibCheck',
      '--noUnusedLocals',
      '--noUncheckedIndexedAccess',
      ...files,
    ],
    { encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('a component function over its own types is offered for replay', () => {
  const text = `<script setup lang="ts">
interface Item { id: number }
type Mode = 'fast' | 'slow'
function common(a: Item[], b: readonly Item[], mode: Mode, seen: { n: number } | null): number {
  return a.length + b.length
}
function later(done: () => void): void {}
</script>`;
  const names = component.discover(text, 'Card.vue').map((b) => b.name);
  if (names.join() !== 'common') throw new Error(names.join());
});
