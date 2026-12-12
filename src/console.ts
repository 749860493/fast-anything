import { basename } from 'node:path';
import { confirm, isCancel, select, text } from '@clack/prompts';
import type { Engine } from './engine.js';
import type { Command, Options, Session, View } from './model.js';
import { symbolId } from './meta.js';
import { execution, inspectProject } from './ts/project.js';
import { problem } from './problems.js';
import { muted, mint, clip, width, plain, logo } from './terminal.js';
import { printArg } from './guidance.js';
import { priorities, opportunity, costName } from './insights.js';
import { protectedSource } from './languages.js';
type Run = (engine: Engine, cmd: Command, options: Options) => Promise<View>;
type Item = { value: string; label: string; hint?: string };
type Work = { options: Options; label: string; hint: string };

export function parseCommand(value: string) {
  // Preserve Windows paths and quoted empty arguments. No shell expansion.
  const args: string[] = [];
  let quote = '',
    token = '',
    active = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!,
      next = value[i + 1];
    if (c === '\\' && next && ((quote === '"' && next === '"') || (!quote && /\s/.test(next)))) {
      token += next;
      i++;
      active = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      else token += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      active = true;
    } else if (/\s/.test(c)) {
      if (active) {
        args.push(token);
        token = '';
        active = false;
      }
    } else {
      if (['|', ';', '&', '<', '>'].includes(c))
        throw new Error('Use a package script for shell operators.');
      token += c;
      active = true;
    }
  }
  if (quote) throw new Error('Close the quoted argument.');
  if (active) args.push(token);
  if (!args[0]) throw new Error('Enter a program and its arguments.');
  return args;
}

async function pick(message: string, items: Item[], back = true) {
  const options = items.map(({ label, hint, value }) => ({
    value,
    label: clip(label, width() - 9),
    hint: hint ? clip(hint, width() - 10 - label.length) : undefined,
  }));
  if (back) options.push({ value: 'back', label: 'Back', hint: undefined });
  const value = await select({
    message: plain(message),
    options,
    maxItems: Math.max(4, Math.min(10, (process.stdout.rows ?? 24) - 9)),
  });
  if (isCancel(value) || value === 'back') return;
  return value;
}
async function workload(root: string, measureOnly: boolean): Promise<Options | undefined> {
  const project = inspectProject(root);
  const works: Work[] = project.workloads.map((workload) => ({
    options: { workload },
    label: workload,
    hint: 'fast.toml',
  }));
  const other: Work[] = [];
  for (const pkg of project.packages)
    for (const script of pkg.scripts) {
      const isBench = pkg.benchmarks.includes(script);
      const item = {
        options: { script, workspace: pkg.dir },
        label: script,
        hint: pkg.name + (isBench ? ' · benchmark' : ''),
      };
      if (isBench) works.push(item);
      else other.push(item);
    }
  const menu = (items: Work[]) => items.map(({ label, hint }, i) => ({ label, hint, value: String(i) }));
  let id = await pick('What should we measure?', [
    ...menu(works),
    ...(other.length
      ? [{ value: 'other', label: 'Other package scripts', hint: String(other.length) + ' available' }]
      : []),
    { value: 'type', label: 'Enter a command', hint: 'for example, python main.py' },
  ]);
  if (!id) return;
  let o: Options;
  if (id === 'type') {
    const raw = await text({
      message: 'Enter a command that finishes',
      placeholder: 'node bench.mjs',
      validate: (value) => {
        try {
          parseCommand(value ?? '');
        } catch (e) {
          return problem(e).error;
        }
      },
    });
    if (isCancel(raw)) return;
    o = { argv: parseCommand(raw) };
  } else if (id === 'other') {
    id = await pick('Choose a script that finishes', menu(other));
    if (!id) return;
    o = other[Number(id)]!.options;
  } else o = works[Number(id)]!.options;
  const info = execution(root, o);
  console.log(
    '  ' + mint('Run') + '  ' + plain(info.argv?.map(printArg).join(' ') ?? 'fast.toml / ' + o.workload),
  );
  const checks = [info.build, ...(measureOnly ? [] : [info.typecheck, info.test])].filter(Boolean);
  for (const cmd of checks) console.log('  ' + muted('Also   ' + plain(cmd!.map(printArg).join(' '))));
  if (project.configured) console.log('  ' + muted('Uses the project settings and checks in fast.toml.'));
  console.log('  ' + muted('Use a trusted project. Its commands can access your system.'));
  const yes = await confirm({
    message: measureOnly ? 'Run this in a copy?' : 'Test same-language improvements in a copy?',
    initialValue: true,
  });
  if (isCancel(yes) || !yes) return;
  return measureOnly ? o : { ...o, mode: 'native' };
}
export function menuFor(s?: Session): Item[] {
  const menu: Item[] = [
    { value: 'start', label: 'Try a speedup', hint: 'measure and test in a copy' },
    { value: 'scan', label: 'Profile a workload', hint: 'find what takes time' },
  ];
  if (s) {
    const winner = s.attempts.find(
      (a) => a.result?.status === 'keep' && (!s.comparison || s.comparison.includes(a.id)),
    );
    const hasEdit = s.attempts.some((a) => !a.result || a.result.status !== 'keep');
    const work: Item[] = [];
    const top = priorities(s.scan)[0];
    if (top && !winner && !s.applied && s.scan.level !== 'workload')
      work.push({ value: 'context', label: 'Explore the bottleneck', hint: clip(top.symbol.name, 30) });
    if (s.applied) work.push({ value: 'undo', label: 'Undo the applied patch', hint: s.applied });
    else {
      if (winner)
        work.push(
          { value: 'diff', label: 'Review the winning patch' },
          { value: 'apply', label: 'Apply the verified change', hint: 'review first' },
        );
      if (hasEdit) work.push({ value: 'verify', label: 'Test an edited copy' });
      work.push(
        { value: 'go', label: 'Try optimizations', hint: 'use the saved measurement' },
        { value: 'plan', label: 'Compare strategies', hint: 'stay or change language' },
        { value: 'prepare', label: 'Create an editable copy', hint: 'for you or your agent' },
      );
    }
    if (top && (winner || s.applied) && s.scan.level !== 'workload')
      work.push({ value: 'context', label: 'Explore the bottleneck', hint: clip(top.symbol.name, 30) });
    work.push(
      { value: 'status', label: 'View results', hint: clip(s.scan.command, 34) },
      { value: 'report', label: 'Generate an offline report' },
      { value: 'history', label: 'Switch session' },
    );
    menu.unshift(...work);
  }
  menu.push(
    { value: 'inspect', label: 'Find scripts and checks' },
    { value: 'doctor', label: 'Check installed tools' },
    { value: 'quit', label: 'Quit' },
  );
  return menu;
}

async function strategy(e: Engine, s: Session, cmd: Command): Promise<Options | undefined> {
  const mode = (await pick('How should we optimize?', [
    { value: 'native', label: 'Keep the original language', hint: 'start here' },
    ...(s.scan.ports
      ? [
          { value: 'auto', label: 'Consider both paths', hint: 'include suitable ports' },
          { value: 'port', label: 'Try another language', hint: 'compare available compilers' },
        ]
      : []),
  ])) as Options['mode'];
  if (!mode) return;
  const o: Options = { session: s.id, mode };
  const file = s.scan.level === 'workload';
  const sources = file
    ? s.scan.hot.filter((h) => h.known && !protectedSource(h.symbol.file))
    : priorities(s.scan);
  const focus = await pick(file ? 'Which source file?' : 'Which function?', [
    ...(!file && mode !== 'port' && sources.filter((h) => h.rewrites?.length).length > 1
      ? [{ value: 'bundle', label: 'Try changes together', hint: 'up to three functions' }]
      : []),
    ...(file
      ? []
      : [{ value: 'recommended', label: 'Recommended function', hint: 'based on your measurements' }]),
    ...sources.map((h) => ({
      value: symbolId(h.symbol),
      label: file ? h.symbol.file : h.symbol.name,
      hint: file
        ? ''
        : (h.rewrites?.length ? 'built-in edit · ' : '') +
          Math.round(h.share * 100) +
          '%  ' +
          h.symbol.file,
    })),
  ]);
  if (!focus) return;
  if (focus === 'bundle') o.bundle = true;
  else if (focus !== 'recommended') o.focus = focus;
  if (cmd === 'prepare' || (cmd === 'go' && mode === 'port')) {
    const p = (await e.execute('plan', o)).plan!;
    const item = await pick(
      'Choose an approach',
      p.choices.map((c) => ({
        value: c.strategy,
        label: c.rewrite?.title ?? c.strategy,
        hint: c.language + (c.available ? '' : ' · missing ' + c.tool),
      })),
    );
    if (!item) return;
    o.strategy = item;
  }
  return o;
}

export async function consoleUI(e: Engine, run: Run) {
  const root = e.vault.root;
  console.log(logo(basename(root), true));
  console.log('  ' + muted('Use ↑ ↓ to move, Enter to choose and Esc to go back.'));
  let session: string | undefined;
  for (;;) {
    const recent = e.vault.list();
    if (!session || !recent.includes(session)) session = recent[0];
    const saved = session ? e.vault.load(session) : undefined;
    const picked = await pick(
      saved ? 'Session · ' + clip(saved.scan.command, width() - 17) : 'What would you like to do?',
      menuFor(saved),
      false,
    );
    if (!picked || picked === 'quit') return;
    try {
      let cmd = picked as Command,
        o: Options = {};
      if (picked === 'start' || cmd === 'scan') {
        cmd = picked === 'start' ? 'go' : 'scan';
        const selected = await workload(root, cmd === 'scan');
        if (!selected) continue;
        o = selected;
        if (cmd === 'scan' && !o.whole && !o.profileCommand) {
          const app = execution(root, o).argv?.[0]?.split(/[\\/]/).at(-1) ?? '';
          if (/^(?:node|tsx|python(?:3(?:\.\d+)?)?)(?:\.exe)?$/i.test(app)) {
            const depth = await pick('How much detail?', [
              { value: 'full', label: 'Full scan', hint: 'map the project and count repeated calls' },
              { value: 'quick', label: 'Quick scan', hint: 'sampled files only · skip call counts' },
            ]);
            if (!depth) continue;
            if (depth === 'quick') o.quick = true;
          }
        }
      } else if (cmd === 'history') {
        const data = await e.execute('history');
        const key = await pick(
          'Choose a session',
          data.history!.map((s) => ({
            value: s.id,
            label: s.command,
            hint: s.created.slice(0, 10) + ' · ' + s.verdict,
          })),
        );
        if (!key) continue;
        session = key;
        cmd = 'status';
        o = { session };
      } else if (saved && cmd !== 'inspect' && cmd !== 'doctor') {
        o.session = saved.id;
        if (['plan', 'go', 'prepare'].includes(cmd)) {
          const opts = await strategy(e, saved, cmd);
          if (!opts) continue;
          o = opts;
        }
        if (cmd === 'context') {
          const choice = await pick(
            'Inspect a measured function',
            priorities(saved.scan).map((h) => {
              const info = opportunity(saved.scan, h);
              return {
                value: symbolId(h.symbol),
                label: h.symbol.name,
                hint: (info.share * 100).toFixed(1) + '% · ' + costName(info.kind) + ' · ' + h.symbol.file,
              };
            }),
          );
          if (!choice) continue;
          o.focus = choice;
        }
        if (cmd === 'verify') {
          const id = await pick(
            'Which copy did you edit?',
            saved.attempts.map((a) => ({
              value: a.id,
              label: a.id + ' · ' + a.focus.name,
              hint: a.result?.status ?? 'ready',
            })),
          );
          if (!id) continue;
          o.attempt = id;
        }
        if (cmd === 'apply' || cmd === 'undo') {
          if (cmd === 'apply') {
            const diff = await run(e, 'diff', o);
            if (diff.draftChanged) continue;
            o.attempt = diff.attempt?.id;
          }
          const ok = await confirm({
            message:
              cmd === 'apply'
                ? 'Apply these changes to your source files?'
                : 'Restore the files changed by this patch?',
            initialValue: false,
          });
          if (isCancel(ok) || !ok) continue;
        }
      }
      const v = await run(e, cmd, o);
      if (v.session) session = v.session;
    } catch (error) {
      const failure = problem(error);
      console.error('  ' + failure.error + (failure.hint ? '\n  ' + failure.hint : ''));
    }
  }
}
