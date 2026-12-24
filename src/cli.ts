#!/usr/bin/env node
import { mapMcpActions } from './mcp-routes.js';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';

import type { Engine } from './engine.js';
import type { Command, Options } from './model.js';
import { commands, version } from './meta.js';
import { help, render, spinner } from './ui.js';

import { helpData } from './help.js';
import { problem } from './problems.js';
import { compact, forProject } from './guidance.js';
import { demo } from './demo.js';
import { activity } from './progress.js';
import { limitFlags, limitFlag, limitKeys } from './limits.js';
const args = process.argv.slice(2);
const split = args.indexOf('--');
const flags = split < 0 ? args : args.slice(0, split);
const argv = split < 0 ? undefined : args.slice(split + 1);
const small = flags.includes('--compact');
const json = small || flags.includes('--json');
const legacyTools = flags.includes('--legacy-tools');
const details = flags.includes('--details');
const strings = [
  ...limitFlags,
  'cwd',
  'config',
  'checks',
  'only',
  'plan-hash',
  'patch',
  'script',
  'workspace',
  'session',
  'attempt',
  'workload',
  'mode',
  'target',
  'focus',
  'also',
  'strategy',
  'agent',
  'runs',
  'gain',
  'rounds',
  'limit',
  'test',
  'build',
  'profile-command',
  'inputs',
  'scenario',
  'base',
  'since',
  'head',
  'steps',
  'timeout',
  'max-slowdown',
  'max-growth',
  'budget',
  'goal',
  'objectives',
  'artifact',
  'compare',
  'delivery',
  'baseline-delivery',
  'downloads',
  'price-per-gb',
  'storage-per-gb',
  'months',
  'currency',
  'max-bytes',
  'language',
];
const booleans = [
  'dry-run',
  'markdown',
  'autonomous',
  'no-memory',
  'legacy-tools',
  'auto',
  'native',
  'port',
  'alloc',
  'quick',
  'deep',
  'bundle',
  'whole',
  'resident',
  'calls',
  'no-infer',
  'json',
  'compact',
  'details',
  'help',
  'version',
];
function parse() {
  const defs: Record<string, { type: 'boolean' | 'string'; short?: string; multiple?: boolean }> = {};
  for (const k of strings) defs[k] = { type: 'string' };
  for (const k of booleans) defs[k] = { type: 'boolean' };
  defs.also!.multiple = true;
  defs.help!.short = 'h';
  defs.version!.short = 'v';
  const { values: f, positionals } = parseArgs({
    args: flags,
    options: defs,
    allowPositionals: true,
    strict: true,
  });
  if (f.version) {
    console.log(json ? JSON.stringify({ version }) : version);
    return;
  }
  if (f.help || positionals[0] === 'help') {
    const topic = positionals[0] === 'help' ? positionals[1] : positionals[0];
    console.log(json ? JSON.stringify(helpData(topic)) : help(topic));
    return;
  }
  if (positionals[0] === 'pr')
    return { name: 'pr', root: resolve(String(f.cwd ?? '.')), input: {}, config: undefined };
  if (f.patch !== undefined || f.markdown)
    throw new Error('Use --patch or --markdown with pr.');
  if (positionals[0] === 'demo') {
    if (
      positionals.length > 2 ||
      argv ||
      Object.keys(f).some((k) => !['json', 'compact', 'details'].includes(k))
    )
      throw new Error('Use demo with a built-in example only. Try fast-anything demo --help.');
    return { ...demo(positionals[1]), config: undefined };
  }
  const modes = ['auto', 'native', 'port'].filter((k) => f[k]);
  if (modes.length + Number(!!f.mode) > 1) throw new Error('Pick exactly one mode');
  const input: Record<string, unknown> = {};
  if (argv && !argv.length) throw new Error('Add a program and its arguments after --.');
  for (const key of strings) if (key !== 'cwd' && f[key] !== undefined) input[key] = f[key];
  for (const key of Object.keys(limitKeys) as (keyof typeof limitKeys)[]) {
    const flag = limitFlag(key);
    if (f[flag] !== undefined) {
      input[key] = f[flag];
      delete input[flag];
    }
  }
  if (modes.length) input.mode = modes[0];
  if (f['dry-run']) input.dryRun = true;
  if (f['plan-hash'] !== undefined) {
    input.planHash = f['plan-hash'];
    delete input['plan-hash'];
  }
  if (f['baseline-delivery'] !== undefined) {
    input.baselineDelivery = f['baseline-delivery'];
    delete input['baseline-delivery'];
  }
  if (f.bundle) input.bundle = true;
  if (f.alloc) input.alloc = true;
  if (f.quick) input.quick = true;
  if (f.deep) input.deep = true;
  if (f.autonomous) input.autonomous = true;
  if (f['no-memory']) input.noMemory = true;
  if (f.objectives !== undefined)
    input.objectives = String(f.objectives)
      .split(',')
      .map((x) => x.trim());
  if (f.whole) input.whole = true;
  if (f.resident) input.resident = true;
  if (f.calls) input.calls = true;
  if (f['no-infer']) input.noInfer = true;
  if (f['profile-command']) {
    input.profileCommand = JSON.parse(String(f['profile-command']));
    delete input['profile-command'];
  }
  for (const key of ['runs', 'limit', 'rounds', 'steps', 'timeout']) {
    if (f[key] === undefined) continue;
    if (!/^\d+$/.test(String(f[key]))) throw new Error('Use whole digits for --' + key + '.');
    input[key] = Number(f[key]);
  }
  for (const [key, flag] of Object.entries({
    downloads: 'downloads',
    pricePerGb: 'price-per-gb',
    storagePerGb: 'storage-per-gb',
    months: 'months',
    maxBytes: 'max-bytes',
  })) {
    if (f[flag] === undefined) continue;
    const n = String(f[flag]);
    if (['downloads', 'months', 'maxBytes'].includes(key) && !/^\d+$/.test(n))
      throw new Error('Use digits without separators for --' + flag + ', e.g. 50000.');
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(n))
      throw new Error('Use a nonnegative decimal number for --' + flag + '.');
    delete input[flag];
    input[key] = Number(n);
  }
  if (f.since !== undefined) {
    if (f.base !== undefined) throw new Error('Choose --base or --since.');
    input.base = f.since;
    delete input.since;
  }
  for (const key of ['slowdown', 'growth']) {
    const flag = 'max-' + key;
    if (f[flag] === undefined) continue;
    const raw = String(f[flag]).replace(/%$/, '');
    if (!/^(?:\d+\.?\d*|\.\d+)$/.test(raw)) throw new Error('Use a percentage for --' + flag + ', e.g. 5.');
    input[key] = Number(raw) / 100;
    delete input[flag];
  }
  if (f.budget !== undefined) {
    const duration = /^(\d+)([smh]?)$/.exec(String(f.budget));
    if (!duration) throw new Error('Use a duration for --budget, e.g. 90s, 5m or 1h.');
    input.budget = Number(duration[1]) * (duration[2] === 'h' ? 3600 : duration[2] === 'm' ? 60 : 1);
  }
  if (f.gain !== undefined) {
    const raw = String(f.gain).replace(/%$/, '');
    if (!/^(?:\d+\.?\d*|\.\d+)$/.test(raw)) throw new Error('Use a percentage for --gain, e.g. 5.');
    input.gain = Number(raw) / 100;
  }
  for (const key of ['test', 'build']) if (f[key]) input[key] = JSON.parse(String(f[key]));
  if (argv?.length) input.argv = argv;
  if (positionals.length > 1) throw new Error('Use -- before a workload command');
  const name =
    positionals[0] ?? (f.scenario ? 'service' : argv?.length || f.script || f.workspace ? 'go' : undefined);
  if (f.config !== undefined && name !== 'mcp')
    throw new Error('Use --config with fast-anything mcp only.');
  if (f['legacy-tools'] && (name === 'mcp' ? !!f.config : !(json && name)))
    throw new Error('Use --legacy-tools only with mcp or a JSON command.');
  delete input.config;
  if (!name && Object.keys(input).length)
    throw new Error('Choose a command first. Try fast-anything optimize, size or scan. See --help.');
  if (name === 'mcp' && (Object.keys(input).length || json || details))
    throw new Error('Use mcp with --cwd and optionally --config or --legacy-tools.');
  return {
    name,
    root: resolve(String(f.cwd ?? '.')),
    input: input as Options,
    config: f.config,
    legacy: !!f['legacy-tools'],
  };
}
async function invoke(engine: Engine, cmd: Command, o: Options, guided = false) {
  const indicator = json ? undefined : spinner(activity(cmd, o));
  const control = new AbortController();
  const cancel = () => {
    if (!control.signal.aborted) indicator?.update('Stopping and cleaning up');
    control.abort(new Error('Operation cancelled.'));
  };
  process.on('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  process.once('SIGHUP', cancel);
  let release: (() => void) | undefined;
  try {
    if (guided && process.stdin.isTTY) release = (await import('./menu.js')).watchStop(cancel);
    const e = new (await import('./engine.js')).Engine(
      engine.vault.root,
      indicator?.update,
      control.signal,
    );
    const view = forProject(await e.execute(cmd, o), e.vault.root, json, legacyTools);
    const v = json ? mapMcpActions(view, legacyTools) : view;
    indicator?.stop();
    if (!json && v.service) v.message = (await import('./service/index.js')).renderService(v.service);
    if (!json && v.regression)
      v.message = (await import('./regression/index.js')).renderRegression(v.regression, details);
    console.log(
      json
        ? JSON.stringify({ schema: 1, ...(small ? compact(v) : v) })
        : render({ ...v, root: e.vault.root }, details, guided),
    );
    if (!guided && v.check) process.exitCode = v.check.exitCode;
    else if (
      !guided &&
      ((cmd === 'verify' && (v.attempt?.result?.status !== 'keep' || (!!v.tradeoffs && !v.winner))) ||
        ((cmd === 'go' || cmd === 'optimize') && !v.winner && !v.size?.changed) ||
        (v.size?.budget && !v.size.budget.passed) ||
        (v.resources?.limits && v.resources.limits.status !== 'pass') ||
        (v.leaks && v.leaks.status !== 'stable') ||
        (v.regression && v.regression.status !== 'pass'))
    )
      process.exitCode = 3;
    return v;
  } catch (e) {
    indicator?.stop();
    throw e;
  } finally {
    release?.();
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    process.off('SIGHUP', cancel);
  }
}
async function main() {
  const p = parse();
  if (!p) return;
  if (p.name === 'pr') {
    const { runPR } = await import('./pr/command.js');
    process.exitCode = await runPR(args);
    return;
  }
  if (p.name === 'mcp') {
    if (p.config !== undefined) {
      const { connection } = await import('./connection.js');
      console.log(connection(p.root, String(p.config)));
      return;
    }
    const { serve } = await import('./mcp.js');
    await serve(p.root, 'legacy' in p && p.legacy === true);
    return;
  }
  if (!p.name && (!process.stdin.isTTY || !process.stdout.isTTY || json)) {
    console.log(json ? JSON.stringify(helpData()) : help());
    return;
  }
  const { Engine } = await import('./engine.js');
  const engine = new Engine(p.root);
  if (!p.name) {
    const { withKeyboard, MenuInterrupt } = await import('./menu.js');
    const { consoleUI } = await import('./console.js');
    try {
      return await withKeyboard(() => consoleUI(engine, (e, name, args) => invoke(e, name, args, true)));
    } catch (error) {
      if (error instanceof MenuInterrupt) {
        process.exitCode = 130;
        return;
      }
      throw error;
    }
  }
  if (!commands.includes(p.name as Command)) throw new Error('Unknown command ' + p.name + '. Try --help');
  await invoke(engine, p.name as Command, p.input);
}
main().catch((e) => {
  // Point the hint at the command that was run, not at a fixed one.
  const known: string[] = [...commands, 'pr', 'demo', 'mcp', 'help'];
  const ran = flags.find((a) => known.includes(a));
  const failure = problem(e, ran);
  if (json)
    console.log(
      JSON.stringify({
        ...failure,
        error: { message: failure.error, code: failure.code, hint: failure.hint },
      }),
    );
  else console.error('\n  × ' + failure.error + (failure.hint ? '\n    ' + failure.hint : '') + '\n');
  process.exitCode = failure.code === 'cancelled' ? 130 : 1;
});
