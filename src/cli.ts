#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';

import type { Engine } from './engine.js';
import type { Command, Options } from './model.js';
import { commands, version } from './meta.js';
import { help, render, spinner } from './ui.js';

import { helpData } from './help.js';
import { problem } from './problems.js';
import { compact, forProject } from './guidance.js';
const args = process.argv.slice(2);
const split = args.indexOf('--');
const flags = split < 0 ? args : args.slice(0, split);
const argv = split < 0 ? undefined : args.slice(split + 1);
const small = flags.includes('--compact');
const json = small || flags.includes('--json');
const details = flags.includes('--details');
const strings = [
  'cwd',
  'config',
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
];
const booleans = [
  'auto',
  'native',
  'port',
  'alloc',
  'quick',
  'bundle',
  'whole',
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
  const modes = ['auto', 'native', 'port'].filter((k) => f[k]);
  if (modes.length + Number(!!f.mode) > 1) throw new Error('Pick exactly one mode');
  const input: Record<string, unknown> = {};
  for (const key of strings) if (key !== 'cwd' && f[key] !== undefined) input[key] = f[key];
  if (modes.length) input.mode = modes[0];
  if (f.bundle) input.bundle = true;
  if (f.alloc) input.alloc = true;
  if (f.quick) input.quick = true;
  if (f.whole) input.whole = true;
  if (f['no-infer']) input.noInfer = true;
  if (f['profile-command']) {
    input.profileCommand = JSON.parse(String(f['profile-command']));
    delete input['profile-command'];
  }
  for (const key of ['runs', 'limit', 'rounds']) if (f[key] !== undefined) input[key] = Number(f[key]);
  if (f.gain !== undefined) input.gain = Number(String(f.gain).replace(/%$/, '')) / 100;
  for (const key of ['test', 'build']) if (f[key]) input[key] = JSON.parse(String(f[key]));
  if (argv?.length) input.argv = argv;
  if (positionals.length > 1) throw new Error('Use -- before a workload command');
  const name = positionals[0] ?? (argv?.length || f.script || f.workspace ? 'go' : undefined);
  if (f.config !== undefined && name !== 'mcp')
    throw new Error('Use --config with fast-anything mcp only.');
  delete input.config;
  return { name, root: resolve(String(f.cwd ?? '.')), input: input as Options, config: f.config };
}
async function invoke(engine: Engine, cmd: Command, o: Options) {
  const indicator = json ? undefined : spinner();
  const control = new AbortController();
  const cancel = () => control.abort(new Error('Operation cancelled.'));
  process.once('SIGINT', cancel);
  try {
    const e = new (await import('./engine.js')).Engine(
      engine.vault.root,
      indicator?.update,
      control.signal,
    );
    const v = forProject(await e.execute(cmd, o), e.vault.root, json);
    indicator?.stop();
    console.log(json ? JSON.stringify({ schema: 1, ...(small ? compact(v) : v) }) : render(v, details));
    if ((cmd === 'verify' && v.attempt?.result?.status !== 'keep') || (cmd === 'go' && !v.winner))
      process.exitCode = 3;
    return v;
  } catch (e) {
    indicator?.stop();
    throw e;
  } finally {
    process.off('SIGINT', cancel);
  }
}
async function main() {
  const p = parse();
  if (!p) return;
  if (p.name === 'mcp') {
    if (p.config !== undefined) {
      const { connection } = await import('./connection.js');
      console.log(connection(p.root, String(p.config)));
      return;
    }
    const { serve } = await import('./mcp.js');
    await serve(p.root);
    return;
  }
  if (!p.name && (!process.stdin.isTTY || !process.stdout.isTTY || json)) {
    console.log(json ? JSON.stringify(helpData()) : help());
    return;
  }
  const { Engine } = await import('./engine.js');
  const engine = new Engine(p.root);
  if (!p.name) {
    return (await import('./console.js')).consoleUI(engine, invoke);
  }
  if (!commands.includes(p.name as Command)) throw new Error('Unknown command ' + p.name + '. Try --help');
  await invoke(engine, p.name as Command, p.input);
}
main().catch((e) => {
  const failure = problem(e);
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
