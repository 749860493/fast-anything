import { basename } from 'node:path';
import { homedir } from 'node:os';
import type { View, Attempt, Result, Options } from './model.js';
import { symbolId, trialName, uncertainTiming, replayLabel, replayTitle, sensitivity } from './meta.js';
import { axisLabels } from './decision.js';
import type { Axis } from './tradeoffs.js';
import { recheckLabel } from './calibration.js';
import { limitKeys, limitText } from './limits.js';
import { clean } from './system.js';
import {
  width,
  clip,
  columns,
  wrap,
  coral,
  ivory,
  mint,
  muted,
  bold,
  amber,
  plain,
  pct,
  time,
  bar,
  sampleBar,
  location,
  logo,
  brandLine,
  pad,
} from './terminal.js';
import { helpText } from './help.js';
import { costName, outputWarnings } from './insights.js';
import { commandText, printArg } from './guidance.js';
import { money } from './size/cost.js';
import { labels, measuredRows, memoryScope, quantity, targetMetric, type Metric } from './measurements.js';
export { logo };
export const help = (topic?: string) =>
  logo(topic ? 'Help  /  ' + plain(topic) : undefined, !topic) + helpText(topic);
const shortenHome = (path: string) =>
  path.startsWith(homedir()) ? '~' + path.slice(homedir().length) : path;

// Describe the difference between medians. Only the worker decides whether it
// is reliable enough to accept, and a zero baseline has no percentage change.
function difference(before: number, after: number, format: (n: number) => string) {
  const delta = Math.abs(before - after);
  if (!delta) return 'No change';
  const amount = format(delta) + (after < before ? ' less' : ' more');
  if (!before) return amount;
  const share = delta / before;
  return amount + ' (' + (share < 0.0005 ? '<0.1%' : pct(share)) + ')';
}

// A port can also deliver build outputs which don't appear in the source diff.
function buildOutputs(a: Attempt) {
  const patch = new Set(a.paths);
  return Object.keys(a.files ?? {}).filter((path) => !patch.has(path));
}

function why(result: Result) {
  const reason = result.reason.split('\n')[0]!;
  const timing = uncertainTiming(result);
  if (timing)
    return timing.promising
      ? 'The typical run was faster, but the improvement varied too much to verify.'
      : 'The timings did not show a reliable improvement above the required minimum.';
  if (/^candidate output, state or exit status differs from original$/i.test(reason))
    return 'The output, state or exit status changed. Compare both versions with the same input before retrying.';
  if (/^(base|control) output, state or exit status differs from original$/i.test(reason))
    return 'The original command gave different results across runs. Use repeatable inputs and output.';
  switch (reason) {
    case 'insufficient whole-workload evidence. Print a deterministic result or declare outputs or state in fast.toml':
      return 'No result to compare. Print a repeatable result or declare output files or state in fast.toml.';
    case 'missing peak memory samples':
      return 'Peak memory could not be checked. Try a longer command before verifying again.';
    case 'memory budget exceeded':
      return 'Peak memory grew beyond the allowed limit. Reduce the memory used by the edit.';
    case 'slower than baseline':
      return 'The edited command took longer. Try a different change.';
    case 'timing uncertainty crosses the slowdown limit':
      return 'The command may be slower than allowed. Measure again on a quiet machine.';
    case 'control timing noise exceeds the slowdown limit. Repeat with a steadier workload':
      return 'The original command varied more than the allowed slowdown. Keep inputs and machine load steady.';
    case 'elapsed time exceeds the requested slowdown limit':
      return 'The command ran slower than allowed. Reduce the extra work in the edited version.';
    case 'resource savings did not clear noise and the minimum gain':
      return 'The measurements did not show a reliable saving above the required minimum.';
    case 'GPU counters cover only the direct process and the workload started children':
      return 'Child processes were outside the GPU measurement. Run the GPU program directly.';
    default:
      return reason;
  }
}

// Preserve argument boundaries and spacing in the review. Escape control
// characters before printing them so the reviewed command stays visible.
function previewFields(config: Options) {
  const names: Partial<Record<keyof Options, string>> = {
    argv: 'Command',
    script: 'Package script',
    workspace: 'Package',
    workload: 'Saved command',
    build: 'Build',
    test: 'Test',
    scenario: 'Service',
    focus: 'Function',
    inputs: 'Examples',
    artifact: 'Files',
    maxBytes: 'Size limit',
    base: 'Compare with',
    head: 'Revision',
    slowdown: 'Allowed slowdown',
    growth: 'Allowed growth',
    goal: 'Goal',
    timeout: 'Timeout',
    noInfer: 'Skip inferred checks',
    resident: 'Measure process memory',
    runs: 'Runs',
  };
  const arg = (value: string) => {
    if (plain(value) === value && !/[\u2028\u2029]/.test(value)) return printArg(value);
    return JSON.stringify(value).replace(
      /[\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    );
  };
  return Object.entries(config).map(([field, value]) => {
    const key = field as keyof Options;
    const metric = Object.hasOwn(limitKeys, key) ? limitKeys[key as keyof typeof limitKeys] : undefined;
    const name = metric
      ? (metric === 'elapsed' ? 'Elapsed time' : labels[metric]) + ' limit'
      : (names[key] ?? field);
    let text: string;
    if (Array.isArray(value)) text = value.map(arg).join(' ');
    else if (typeof value === 'boolean') text = value ? 'Yes' : 'No';
    else if (typeof value === 'string') text = arg(value);
    else if (key === 'growth' || key === 'slowdown') text = Number((value * 100).toPrecision(12)) + '%';
    else if (key === 'maxBytes') text = value.toLocaleString('en-US') + ' bytes';
    else text = String(value) + (key === 'timeout' ? ' s' : '');
    return { name, text };
  });
}

function trial(a: Attempt, winner: string | undefined, details: boolean, axes: readonly Axis[] = []) {
  const { result: r } = a,
    t = r?.timing,
    p = r?.replay;
  const label =
    a.id === winner
      ? mint('Verified')
      : !r
        ? amber('Needs an edit')
        : r.status === 'keep'
          ? mint('Passed')
          : r.status === 'inconclusive'
            ? amber('Inconclusive')
            : coral('Rejected');
  const w = width(),
    lines: string[] = [];
  const name = a.additional?.length
    ? a.additional.length + 1 + ' functions in one patch'
    : a.implementation === 'custom'
      ? 'Custom edit · ' + a.focus.name
      : a.implementation === 'editor'
        ? 'Editor · ' + a.focus.name
        : (a.choice.rewrite?.title ?? a.choice.strategy);
  const target = a.id + ' / ' + a.choice.language;
  if (w < columns(label + name + target) + 10) {
    lines.push('  ' + label + '   ' + muted(clip(target, w - columns(label) - 6)));
    lines.push(...wrap(name, w - 4).map((s) => '  ' + ivory(s)));
  } else lines.push('  ' + label + '   ' + ivory(plain(name)) + '   ' + muted(plain(target)));
  if (a.paths?.length && (details || a.id === winner)) {
    const shown = details ? a.paths : a.paths.slice(0, 2);
    const more = a.paths.length - shown.length;
    const files = 'Files in patch · ' + shown.join(', ') + (more ? ' and ' + more + ' more' : '');
    lines.push(...wrap(files, w - 4).map((s) => '  ' + muted(s)));
    const outputs = buildOutputs(a);
    if (outputs.length)
      lines.push(...wrap('Build outputs · ' + outputs.join(', '), w - 4).map((s) => '  ' + muted(s)));
  }
  if (r && r.status !== 'keep' && !t?.limits?.checks.some((c) => limitText(c) === r.reason)) {
    const tone = r.status === 'rejected' ? coral : amber;
    lines.push(...wrap(why(r), w - 4).map((s) => '  ' + tone(s)));
  }
  if (a.additional?.length) {
    for (const h of [{ focus: a.focus, rewrite: a.choice.rewrite }, ...a.additional]) {
      const evidence = p?.targets?.find((entry) => entry.source === symbolId(h.focus))?.counts;
      const tested = evidence ? ' · ' + (evidence.recorded + evidence.generated) + ' calls' : '';
      lines.push('    ' + clip(symbolId(h.focus) + tested, w - 6));
      if (details && h.rewrite) lines.push('    ' + muted(clip(h.rewrite.title, w - 6)));
    }
  }
  if (t) {
    const goal = targetMetric(t);
    const duration = (n: number) => (n >= 1 ? quantity(n, 'seconds') : time(n));
    const metric = goal ? t.resources?.[goal] : undefined;
    const note = (text: string, tone = muted) => {
      for (const part of wrap(text, w - 4)) lines.push('  ' + tone(part));
    };
    if (goal && !metric) note(labels[goal] + ' unavailable for this command.', amber);
    else {
      const { before, after } = metric ?? t;
      const format = (n: number) => (metric ? quantity(n, metric.unit) : duration(n));
      const longest = Math.max(before, after);
      const paint = after > before ? amber : a.id === winner ? mint : ivory;
      const title = goal ? labels[goal] : 'Elapsed time per run';
      const sampled = goal === 'vram' || goal === 'gpu';
      const n = Math.min(32, w - Math.max(columns(format(before)), columns(format(after))) - 16);
      if (a.id === winner && longest > 0 && n >= 10) {
        lines.push(
          '',
          '  ' + bold(title) + (sampled ? muted('  ·  sampled') : ''),
          '  Before   ' + bar(before / longest, n, muted) + '   ' + format(before),
          '  After    ' + bar(after / longest, n, paint) + '   ' + paint(format(after)),
        );
      } else {
        note(title + (sampled ? ' (sampled)' : '') + '   ' + format(before) + ' → ' + format(after), ivory);
      }
      const ratio = !goal && t.speedup > 0 ? ' · ' + t.speedup.toFixed(2) + '× speed' : '';
      note(difference(before, after, format) + ratio, paint);
      if (details && metric && metric.low != null && metric.high != null && metric.noise != null) {
        const threshold = Math.max(1 + metric.noise, 1 / (1 - t.minGain));
        note(
          'Resource ratio (original / trial)   95% interval ' +
            metric.low.toFixed(2) +
            '–' +
            metric.high.toFixed(2) +
            '× · required lower bound > ' +
            threshold.toFixed(2) +
            '×',
        );
      }
    }
    if (goal)
      note(
        'Elapsed time   ' +
          duration(t.before) +
          ' → ' +
          duration(t.after) +
          ' · ' +
          difference(t.before, t.after, duration),
        ivory,
      );
    for (const row of measuredRows(t)) {
      if (
        row.selected ||
        (!details &&
          !axes.some((axis) => axis === row.key) &&
          row.key !== 'memory' &&
          !(goal && row.key === 'cpu') &&
          !(goal === 'memory' && row.key === 'resident'))
      )
        continue;
      const change = row.change === '—' ? '' : ' · ' + row.change;
      note(row.label + '   ' + row.before + ' → ' + row.after + change);
    }
    if (t.resources?.resident && (details || goal === 'memory')) note(memoryScope);
    if (
      goal !== 'memory' &&
      t.resources &&
      !t.resources.memory &&
      t.memoryRatio == null &&
      r?.reason !== 'missing peak memory samples'
    )
      note('Peak memory unavailable for the whole command.');
    for (const check of t.limits?.checks ?? [])
      note(limitText(check), check.status === 'pass' ? mint : amber);
    if (t.recheck && (details || !t.recheck.agrees))
      note(recheckLabel(t.recheck), t.recheck.agrees ? muted : amber);
    if (details) {
      note(
        'Time ratio · 95% interval ' +
          t.low.toFixed(2) +
          '–' +
          t.high.toFixed(2) +
          '× · noise ' +
          pct(t.noise) +
          ' · peak memory ' +
          (t.memoryRatio == null ? 'unavailable' : t.memoryRatio.toFixed(2) + '× original'),
      );
    }
    const threshold = uncertainTiming(r);
    if (threshold) note(threshold.message);
    const runs = t.samples.base.length;
    const count = details
      ? runs +
        ' runs per side' +
        (t.extendedFrom ? ', extended from ' + t.extendedFrom : '') +
        ' · minimum gain ' +
        pct(t.minGain)
      : runs + (runs === 1 ? ' run' : ' runs') + ' per version';
    note(count + (goal && t.maxSlowdown !== undefined ? ' · Allowed slowdown ' + pct(t.maxSlowdown) : ''));
  }
  if (r?.testCounts) {
    const c = r.testCounts;
    const value = c.after === null ? 'unconfirmed' : String(c.after);
    lines.push(
      ...wrap('Passing tests · ' + c.runner + ' · ' + c.before + ' → ' + value, w - 4).map(
        (s) => '  ' + (c.after === null || c.after < c.before ? amber(s) : muted(s)),
      ),
    );
  }
  if (r?.suite) {
    const suite = r.suite;
    if (suite.status === 'pass')
      lines.push(...wrap(suite.summary + ' · ' + suite.path, w - 4).map((s) => '  ' + mint(s)));
    for (const step of suite.results) {
      if (!details && step.status === 'pass') continue;
      const title = step.id + ' · ' + step.status + ' · ' + step.summary.split('\n')[0];
      const color = step.status === 'pass' ? muted : step.status === 'fail' ? coral : amber;
      lines.push(...wrap(title, w - 6).map((s) => '    ' + color(s)));
    }
  }
  const checks = [...(r?.checks ?? [])];
  if (p)
    checks.push(
      p.recorded +
        p.generated +
        (p.provided ?? 0) +
        (p.adapter === 'command' ? ' inputs checked' : ' calls checked'),
    );
  if (p?.mutants) checks.push(p.caught + '/' + p.mutants + ' planted errors caught');
  if (t) {
    const observed = r?.observed;
    if (observed?.stdout === 'exact') checks.push('output matched');
    if (observed?.stdout === 'filtered') checks.push('filtered output matched');
    if (observed?.files)
      checks.push(observed.files + (observed.files === 1 ? ' output file' : ' output files'));
    if (observed?.state)
      checks.push(observed.state + (observed.state === 1 ? ' state check' : ' state checks'));
  }
  if (checks.length) {
    const body = wrap(checks.join('  ·  '), w - 7);
    lines.push(...body.map((s, i) => '  ' + (i === 0 ? mint('✓  ') : '   ') + s));
  }
  if (r?.observed?.stdout === 'ignored' || r?.observed?.stdout === 'empty')
    lines.push(...wrap('Standard output ' + r.observed.stdout, w - 4).map((s) => '  ' + amber(s)));
  if (p?.buildFlags?.length)
    lines.push('    ' + muted(clip('Replayed with ' + p.buildFlags.join(', '), w - 6)));
  if (p && details) {
    const text = p.adapter
      ? replayLabel(p)
      : p.recorded +
        ' recorded, including ' +
        p.heldOut +
        ' held out · ' +
        p.generated +
        ' generated · ' +
        p.skipped +
        ' skipped';
    lines.push(...wrap(text, w - 6).map((s) => '    ' + muted(s)));
    if (p.capture) {
      const dropped = p.capture.targets.reduce((n, t) => n + t.unusable, 0);
      const fromTests = p.capture.targets.reduce((n, t) => n + t.fromTests, 0);
      const coverage =
        'Test recording ' +
        p.capture.tests +
        ' · ' +
        fromTests +
        ' test cases kept · ' +
        dropped +
        ' unusable calls';
      lines.push(
        ...wrap(coverage, w - 6).map(
          (s) => '    ' + (p.capture!.tests === 'failed' || dropped ? amber(s) : muted(s)),
        ),
      );
    }
    for (const note of sensitivity(p)) lines.push(...wrap(note, w - 6).map((s) => '    ' + muted(s)));
  }
  if (r?.level === 'workload')
    lines.push(
      ...wrap('Entire command only. No individual calls replayed.', w - 4).map((s) => '  ' + amber(s)),
    );
  if (r && details && r.status !== 'keep') {
    const raw = r.reason.split('\n');
    if (raw[0] === why(r) || uncertainTiming(r) || t?.limits?.checks.some((c) => limitText(c) === raw[0]))
      raw.shift();
    for (const line of raw) lines.push(...wrap(line, w - 6).map((s) => '    ' + muted(s)));
  }
  if (details)
    for (const previous of a.previous ?? []) {
      const timing = previous.result.timing;
      lines.push(
        '    ' +
          muted(
            'Earlier check · ' +
              previous.result.status +
              (timing ? ' · ' + timing.samples.base.length + ' runs · noise ' + pct(timing.noise) : ''),
          ),
      );
    }
  return lines.join('\n');
}

export function render(v: View, details = false, guided = false) {
  const w = width();
  const lines: string[] = [];
  const add = (line: string) => {
    lines.push(line);
  };
  const prose = (text: string, indent = 2, color = (s: string) => s) => {
    for (const part of wrap(text, w - indent - 2)) add(' '.repeat(indent) + color(part));
  };
  const group = (title: string) => {
    const label = clip(title, w - 7);
    add('\n  ' + bold(label) + '  ' + muted('─'.repeat(Math.max(0, w - columns(label) - 6))));
  };
  const context = [v.action, details && v.session ? v.session : v.root ? basename(v.root) : '']
    .filter(Boolean)
    .join('   /   ');
  add('\n' + brandLine(context, w));
  const results = (v.attempts ?? (v.attempt ? [v.attempt] : [])).filter((a) => !v.busy || a.result);
  const win = results.find((a) => a.id === v.winner);
  const showTrials =
    results.length > 0 && v.action !== 'diff' && v.action !== 'undo' && v.action !== 'apply';
  const overview = showTrials && !details && !v.busy;
  if (v.busy && v.action !== 'status' && v.summary) prose(v.summary, 2, amber);
  if (v.check) {
    const check = v.check;
    const kinds = {
      resources: 'Resource use',
      size: 'Build size',
      leaks: 'Memory growth',
      guard: 'Git comparison',
    };
    const statuses = {
      preview: 'Preview',
      pass: 'Passed',
      fail: 'Failed',
      inconclusive: 'Inconclusive',
      error: 'Could not run',
    };
    const tones = { preview: ivory, pass: mint, fail: coral, inconclusive: amber, error: coral };
    group('Project checks');
    prose(check.path, 2, muted);
    prose(check.summary, 2, tones[check.status]);
    for (const result of check.results) {
      add('');
      prose(
        statuses[result.status] + ' · ' + result.id + ' · ' + kinds[result.kind],
        2,
        tones[result.status],
      );
      if (check.status === 'preview' && result.config) {
        const fields = previewFields(result.config);
        for (const { name, text } of fields) add('    ' + muted(name) + '  ' + text);
        if (result.kind === 'leaks' && !result.config.scenario && !result.config.focus)
          prose('Uses fast-leaks.json or the local service in fast-service.json.', 4, muted);
      } else {
        for (const line of result.summary.split('\n')) prose(line, 4);
        if (result.error?.hint) prose(result.error.hint, 4, amber);
      }
    }
    if (check.status === 'preview') {
      add('');
      prose(
        check.runsCode
          ? 'Review the commands, project scripts and referenced files before running these checks.'
          : 'Only file sizes will be read. No project commands are needed.',
        2,
        muted,
      );
    }
  } else if (v.size) {
    const r = v.size;
    const bytes = (value: number) => quantity(value, 'bytes');
    group(r.delivery ? 'Download size  /  ' + r.delivery : 'Build size');
    prose(
      r.artifact + '  ·  ' + r.files.toLocaleString('en-US') + (r.files === 1 ? ' file' : ' files'),
      2,
      ivory,
    );
    if (r.baseline)
      prose('Previous build   ' + bytes(r.baseline.bytes) + '  ·  ' + r.baseline.artifact, 2, muted);
    const before = r.baseline?.bytes ?? r.transferBaseline?.bytes ?? r.bytes;
    if (r.transferBaseline)
      prose(
        'Reference   gzip level 9 on demand · ' + r.transferBaseline.encodedFiles + ' smaller files',
        2,
        muted,
      );
    if (r.changed || r.baseline || r.transferBaseline) {
      const tone = r.after < before ? mint : r.after > before ? amber : ivory;
      const long = Math.max(before, r.after, 1);
      const n = Math.min(32, w - 36);
      if (n >= 8) add('  Before   ' + bar(before / long, n, muted) + '   ' + bytes(before));
      if (n >= 8) add('  After    ' + bar(r.after / long, n, tone) + '   ' + tone(bytes(r.after)));
      else prose(bytes(before) + ' → ' + bytes(r.after), 2, tone);
      const delta = before - r.after;
      prose(
        delta === 0
          ? 'Same byte count'
          : bytes(Math.abs(delta)) +
              (delta > 0 ? ' less' : ' more') +
              (before ? '  ·  ' + pct(Math.abs(delta) / before) : ''),
        2,
        tone,
      );
    } else prose(bytes(r.bytes) + '  ·  ' + r.bytes.toLocaleString('en-US') + ' bytes', 2, bold);
    const paths = r.baseline && 'paths' in r.baseline ? r.baseline.paths : undefined;
    if (paths) {
      group('What changed');
      prose(
        paths.added +
          ' added  ·  ' +
          paths.removed +
          ' removed  ·  ' +
          paths.resized +
          ' resized  ·  ' +
          paths.sameSize +
          ' same size',
      );
      for (const row of [
        ...paths.increases.slice(0, details ? 12 : 4),
        ...paths.decreases.slice(0, details ? 12 : 4),
      ])
        prose(
          (row.changeBytes > 0 ? '+' : '-') + bytes(Math.abs(row.changeBytes)) + '   ' + row.file,
          2,
          row.changeBytes > 0 ? amber : mint,
        );
    }
    if (r.budget)
      prose(
        'Limit ' + bytes(r.budget.limit) + '  ·  ' + (r.budget.passed ? 'within budget' : 'over budget'),
        2,
        r.budget.passed ? mint : coral,
      );
    if (r.delivery) prose('Stored with originals   ' + bytes(r.storedAfter));
    if (r.cost) {
      const c = r.cost;
      const amount = (n: number) => money(n, c.currency);
      group('Estimated cost  /  supplied rates');
      if (c.downloads)
        prose(c.downloads.toLocaleString('en-US') + ' downloads  ·  ' + amount(c.pricePerGb!) + ' per GB');
      if (c.months)
        prose(
          c.months +
            (c.months === 1 ? ' month' : ' months') +
            '  ·  ' +
            amount(c.storagePerGb!) +
            ' per GB per month',
        );
      prose(
        amount(c.before.total) + (r.baseline || r.changed ? ' → ' + amount(c.after.total) : ''),
        2,
        bold,
      );
      if (c.saving !== 0)
        prose(
          amount(Math.abs(c.saving)) + (c.saving > 0 ? ' less' : ' more') + ' over the period',
          2,
          c.saving > 0 ? mint : amber,
        );
      if (c.firstSavingDownload)
        prose(
          'Net savings start at ' +
            c.firstSavingDownload.toLocaleString('en-US') +
            ' full downloads over this period.',
          2,
          ivory,
        );
      prose(c.assumptions, 2, muted);
    }
    if (r.changes.length) {
      group('Verified copies  /  ' + r.changed);
      for (const row of r.changes.slice(0, details ? 20 : 5))
        prose(
          row.file +
            '  ·  ' +
            bytes(row.transferBefore ?? row.before) +
            ' → ' +
            bytes(row.after) +
            '  ·  ' +
            row.codec,
        );
      prose('Copies   ' + r.output, 2, ivory);
      if (details) prose('Checksums   ' + r.manifest);
    }
    if (r.files > 1 && (details || !r.changed)) {
      group('Largest files');
      for (const a of r.largest.slice(0, details ? 12 : 5))
        prose(bytes(a.bytes).padStart(10) + '   ' + a.file);
    }
    if (r.duplicates.groups) {
      group('Duplicate content');
      prose(bytes(r.duplicates.logicalBytes) + ' repeated across ' + r.duplicates.groups + ' groups');
      for (const g of r.duplicates.largest.slice(0, details ? 12 : 3))
        prose(g.copies + ' × ' + bytes(g.bytes) + '   ' + g.examples.join(' · '), 2, muted);
    }
    for (const note of r.notes) prose(note, 2, muted);
  } else if (v.resources) {
    const report = v.resources;
    group('Resources  /  ' + report.runs + ' runs');
    if (report.limits) {
      const { status, checks } = report.limits;
      const verdict =
        status === 'exceeded'
          ? 'Resource limit exceeded'
          : status === 'inconclusive'
            ? 'Could not verify every limit'
            : 'All limits met';
      prose(verdict, 2, status === 'pass' ? mint : status === 'exceeded' ? coral : amber);
      for (const check of checks) prose(limitText(check), 2, check.status === 'pass' ? muted : amber);
    }
    prose('Output checks passed on every run.', 2, mint);
    const rows = Object.keys(labels) as Metric[];
    const range = w >= 67;
    if (w >= 41)
      add(
        '\n  ' + muted('Metric'.padEnd(21) + 'Median'.padStart(12) + (range ? '     Observed range' : '')),
      );
    function reading(label: string, m: NonNullable<typeof report.metrics.memory>) {
      const value = quantity(m.median, m.unit);
      const bounds =
        quantity(Math.min(...m.samples), m.unit) + ' – ' + quantity(Math.max(...m.samples), m.unit);
      if (w >= 41)
        add(
          '  ' +
            pad(label, 21) +
            bold(value.padStart(12)) +
            (range ? '     ' + muted(clip(bounds, w - 40)) : ''),
        );
      else prose(label + '  ' + value);
      if (details && !range) prose('Range ' + bounds, 4, muted);
    }
    reading('Elapsed time', { median: report.seconds, samples: report.samples, unit: 'seconds' });
    for (const key of rows) {
      const m = report.metrics[key];
      if (m) reading(labels[key], m);
    }
    add('');
    const missing = rows.filter(
      (k) =>
        !report.metrics[k] &&
        k !== 'resident' &&
        k !== 'gpu' &&
        k !== 'vram' &&
        !report.limits?.checks.some((c) => c.metric === k && c.status === 'unavailable'),
    );
    if (missing.length)
      prose('Unavailable for this command · ' + missing.map((k) => labels[k]).join(', '), 2, muted);
    if (report.metrics.resident) prose(memoryScope, 2, muted);
    if (report.directGpu) {
      group('Graphics  /  direct process only');
      prose(
        'Child processes are excluded. These readings cannot verify savings for the whole command.',
        2,
        amber,
      );
      for (const key of ['gpu', 'vram'] as const) {
        const m = report.directGpu[key];
        if (m) reading(labels[key], m);
        else prose(labels[key] + ' unavailable.', 2, muted);
      }
      if (details)
        prose(
          'Processes observed per run   ' +
            report.directGpu.processCounts.map((n) => n ?? 'unknown').join(' · '),
          2,
          muted,
        );
    } else if (!report.metrics.gpu && !report.metrics.vram)
      prose('No process GPU readings. For graphics work, run the GPU executable directly.', 2, muted);
    else {
      for (const key of ['gpu', 'vram'] as const)
        if (!report.metrics[key]) prose(labels[key] + ' unavailable.', 2, muted);
      prose('Graphics counters are sampled on the directly launched process.', 2, muted);
    }
    if (report.scope.io) prose(report.scope.io, 2, muted);
    if (details) prose([report.scope.memory, report.scope.cpu].filter(Boolean).join(' · '), 2, muted);
  } else if (v.leaks) {
    const r = v.leaks;
    const tone = r.status === 'growth' ? coral : r.status === 'stable' ? mint : amber;
    const resident = r.runtime === 'resident';
    group(
      resident
        ? 'Process memory  /  ' + (r.counter === 'private' ? 'Private bytes' : 'Resident size')
        : 'Retained memory  /  ' + (r.runtime === 'node' ? 'Node.js' : 'Python'),
    );
    prose(
      r.status === 'growth'
        ? resident
          ? 'Sustained process memory growth'
          : 'Possible memory leak'
        : r.status === 'stable'
          ? 'No sustained growth observed'
          : 'Memory trend uncertain',
      2,
      tone,
    );
    prose(r.reason);
    const unit = r.mode === 'function' ? 'call' : 'request';
    prose(
      'Two fresh processes · 10 measured batches each · ' +
        r.callsPerBatch +
        ' ' +
        unit +
        (r.callsPerBatch === 1 ? '' : 's') +
        ' per batch',
      2,
      muted,
    );
    prose(
      resident
        ? 'OS readings for the directly launched server. Child processes are excluded.'
        : (r.runtime === 'node' ? 'JavaScript heap and external memory' : 'Python traced allocations') +
            ' after garbage collection',
      2,
      muted,
    );
    const all = r.passes.flatMap((p) => p.checkpoints.map((c) => c.bytes));
    const min = Math.min(...all),
      span = Math.max(...all) - min;
    for (const [i, p] of r.passes.entries()) {
      const points = p.checkpoints;
      const graph = points
        .map(
          (c) =>
            '▁▂▃▄▅▆▇█'[Math.round(((c.bytes - min) * 7) / Math.max(1, span, r.thresholdBytes ?? 131072))],
        )
        .join('');
      const label =
        'Run ' +
        (i + 1) +
        '   ' +
        quantity(points[0]!.bytes, 'bytes') +
        ' → ' +
        quantity(points.at(-1)!.bytes, 'bytes');
      if (w >= 50) add('  ' + tone(graph) + '   ' + label);
      else prose(label);
    }
    if (r.status === 'growth') {
      prose('Estimated growth per ' + unit + '   ' + quantity(r.bytesPerCall, 'bytes'), 2, bold);
      if (r.sites.length) group('Where to look  /  both runs');
      for (const s of r.sites.slice(0, details ? 8 : 4))
        prose(s.file + ':' + s.line + '   ' + (s.name ? s.name + '   ' : '') + quantity(s.bytes, 'bytes'));
      if (!r.sites.length && !resident)
        prose(
          'No recurring allocation site was captured. Review retained references along this path.',
          2,
          muted,
        );
    }
    if (details) {
      group('Memory by batch');
      if (r.thresholdBytes)
        prose('Minimum sustained growth   ' + quantity(r.thresholdBytes, 'bytes'), 2, muted);
      if (w >= 41) add('  ' + muted('Batch'.padEnd(10) + 'Run 1'.padStart(13) + 'Run 2'.padStart(14)));
      for (let i = 0; i < r.passes[0]!.checkpoints.length; i++) {
        const label = i ? String(i) : 'Warmup';
        const values = r.passes.map((p) => quantity(p.checkpoints[i]!.bytes, 'bytes'));
        if (w >= 41) add('  ' + label.padEnd(10) + values[0]!.padStart(13) + values[1]!.padStart(14));
        else prose(label + '  ' + values.join(' · '));
      }
    }
  } else if (v.message && v.action !== 'status') for (const s of v.message.split('\n')) prose(s);
  if ((v.action === 'undo' || v.action === 'apply') && v.attempt) {
    const { files, paths } = v.attempt;
    for (const path of files ? Object.keys(files) : (paths ?? [])) {
      const isNew = files?.[path]?.[0] === null;
      const change = v.action === 'undo' ? (isNew ? 'Removed' : 'Restored') : isNew ? 'Added' : 'Updated';
      prose(change + ' · ' + path, 2, ivory);
    }
  }
  if (
    v.summary &&
    v.summary !== 'Done.' &&
    v.summary !== v.message &&
    ![
      'history',
      'context',
      'plan',
      'init',
      'languages',
      'doctor',
      'undo',
      'apply',
      'guard',
      'investigate',
      'service',
      'check',
      'resources',
      'leaks',
    ].includes(v.action)
  ) {
    let content = v.summary.split('\n')[0]!;
    if (showTrials && !v.busy && !v.delivery && !v.applied && !v.undone) {
      if (win) content = 'Your project is unchanged. Review the patch before applying it.';
      else if (v.winner && v.action === 'verify')
        content = 'The verified patch is still ' + v.winner + '. Your project is unchanged.';
      else if (v.outcome === 'rejected' || v.outcome === 'inconclusive')
        content = 'Your project is unchanged.';
    }
    prose(
      content,
      2,
      v.outcome === 'rejected'
        ? coral
        : v.outcome === 'inconclusive'
          ? amber
          : v.outcome === 'verified'
            ? mint
            : ivory,
    );
  }
  const featured = win ?? (results.length === 1 ? results[0] : undefined);
  if (showTrials && featured) {
    group('Result  /  ' + (featured.additional?.length ? 'Combined changes' : featured.focus.name));
    if (overview && v.scan) add('  ' + muted(clip(v.scan.command, w - 4)));
    add(trial(featured, v.winner, details, v.tradeoffs?.axes));
  }
  if (
    showTrials &&
    v.decision &&
    !v.busy &&
    (v.tradeoffs?.excluded.length || v.tradeoffs?.frontier.length)
  ) {
    const d = v.decision;
    const axisText = v.tradeoffs?.axes.map((axis) => axisLabels[axis]).join(' + ') ?? '';
    const wide = columns(axisText) + 26 <= w;
    group('Selected goals' + (wide ? '  /  ' + axisText : ''));
    if (!wide && axisText) prose(axisText, 2, muted);
    prose(d.headline, 2, d.kind === 'preferred' ? mint : amber);
    if (!win && (!featured || d.kind === 'preferred'))
      for (const row of d.measurements) prose(row, 2, ivory);
    for (const note of d.details) prose(note, 2, muted);
    if (details && d.method) prose(d.method, 2, muted);
    if (!v.search && d.stop) prose(d.stop, 2, muted);
  }
  if (v.search) {
    const r = v.search;
    if (details || !featured) group((r.autonomous ? 'Autonomous search' : 'Search') + '  /  ' + r.goal);
    prose(
      [
        r.tried + (r.tried === 1 ? ' trial' : ' trials'),
        r.elapsed.toFixed(1) + 's of ' + r.budget + 's',
        {
          running: 'running',
          exhausted: 'all choices tried',
          budget: 'time budget reached',
          limit: 'trial limit reached',
          'needs-edit': results.find((a) => a.id === v.currentAttempt)?.result
            ? 'draft prepared'
            : 'custom edit needed',
          cancelled: 'interrupted',
        }[r.stop],
      ].join('  ·  '),
      2,
      muted,
    );
    if (r.splitTrials)
      prose('Split a rejected group into smaller trials. Each edit still needs its own checks.', 2, muted);
    if (r.memory)
      prose(
        r.memory.matched +
          ' matching edits from ' +
          r.memory.sessions +
          (r.memory.sessions === 1 ? ' earlier session. ' : ' earlier sessions. ') +
          (r.memory.moved ? 'Trial order updated.' : 'Original order kept.'),
        2,
        muted,
      );
  }
  if (v.context) {
    const { opportunity: o, measured: m, facts: f, checks, constraints, alternatives, runtime } = v.context;
    group('Focus  /  ' + costName(o.kind));
    prose(symbolId(o.focus) + '   ·   line ' + o.focus.line, 2, ivory);
    prose(o.evidence, 2, muted);
    if (m) prose(time(m.self) + ' self   ·   ' + time(m.total) + ' with callees', 2, muted);
    if (runtime) prose('Runs as ' + symbolId(runtime), 2, muted);
    group('What to try');
    prose(o.suggestion, 2, mint);
    prose(o.caution);
    if (o.operation) {
      for (const row of [o.operation.experiment, o.operation.validation])
        if (row !== o.suggestion && row !== o.caution) prose(row);
      prose('The sample shares overlap. Time the entire command to measure any saving.', 2, muted);
    }
    if (f) {
      if (f.callers.length || f.callees.length) {
        group('Sampled calls');
        for (const [caption, rows] of [
          ['From', f.callers],
          ['Into', f.callees],
        ] as const) {
          for (const row of rows.slice(0, details ? 5 : 2))
            prose(caption + '   ' + symbolId(row.symbol) + '   ·   ' + time(row.seconds));
        }
      }
      const sites = f.sites.filter((s) => s.target || s.loopDepth || s.awaited || details);
      if (sites.length || (details && f.imports.length)) {
        group('Source dependencies');
        for (const site of sites.slice(0, details ? 8 : 3))
          prose(
            [
              'L' + site.line,
              site.target ?? site.name,
              site.loopDepth ? 'in loop' : '',
              site.awaited ? 'awaited' : '',
            ]
              .filter(Boolean)
              .join('   ·   '),
          );
        if (details && f.imports.length)
          prose('File imports   ' + f.imports.map((i) => i.file ?? i.module).join(', '), 2, muted);
      }
    }
    group('Verification');
    if (checks.length) prose('Project checks   ' + checks.join('  ·  '), 2, ivory);
    for (const text of constraints) prose(text, 2, amber);
    if (!constraints.length) prose('Compare behavior and full command timing before applying.', 2, muted);
    if (details && alternatives.length) {
      group('Other measured functions');
      for (const row of alternatives) prose(symbolId(row.focus) + '   ·   ' + pct(row.selfShare) + ' self');
    }
  }
  if (v.project) {
    const p = v.project;
    if (p.scenario) {
      group('Local HTTP service');
      prose(p.scenario);
    }
    if (p.configured) {
      group('Saved workloads');
      add('  ' + (p.workloads.map(plain).join(' · ') || 'No workloads in fast.toml'));
    }
    if (p.packages.length) {
      group('Packages  /  ' + p.manager);
      const shown = details
        ? p.packages
        : p.packages
            .toSorted((a, b) => Number(!!b.benchmarks.length) - Number(!!a.benchmarks.length))
            .slice(0, 8);
      for (const pkg of shown) {
        add('  ' + ivory(clip(pkg.name, w - 12)) + '   ' + muted(clip(pkg.dir, w - 12)));
        if (pkg.config && (details || pkg.outDir))
          prose(pkg.config + (pkg.outDir ? ' → ' + pkg.outDir : ''), 4, muted);
        if (pkg.benchmarks.length) prose('Benchmark    ' + pkg.benchmarks.join(', '), 4, mint);
        if (Object.keys(pkg.checks).length)
          prose('Checks       ' + Object.values(pkg.checks).join(', '), 4);
        const more = pkg.scripts.filter(
          (s) => !pkg.benchmarks.includes(s) && !Object.values(pkg.checks).includes(s),
        );
        if (more.length && (details || !pkg.benchmarks.length))
          prose('Other scripts    ' + more.join(', '), 4, muted);
      }
      if (shown.length < p.packages.length)
        prose(p.packages.length - shown.length + ' more packages. Add --details for all.', 2, muted);
    }
    if (!v.actions?.length) {
      group('Examples');
      add('  fast-anything scan -- node bench.mjs\n  fast-anything scan -- python main.py');
    }
    for (const line of p.warnings) prose(line, 2, amber);
  }
  if (details && v.languageSupport && v.languageSupport.length > 1) {
    group('Language · profiling · replay · tools on PATH');
    for (const row of v.languageSupport)
      add(
        '  ' +
          row.language.padEnd(13) +
          row.profile.padEnd(13) +
          row.replay.padEnd(13) +
          clip(row.onPath.join(', ') || '—', w - 43),
      );
    prose('Tool names indicate a PATH match. Run doctor to check common versions.', 2);
  }
  if (v.tools) {
    group('Installed tools');
    for (const [tool, ver] of Object.entries(v.tools))
      add('  ' + (ver ? mint('✓') : muted('·')) + ' ' + tool.padEnd(13) + clip(ver ?? 'not found', w - 19));
  }
  if (v.history) {
    group('Sessions in this project');
    if (!v.history.length) prose('No measurements yet.');
    for (const h of v.history) {
      add('  ' + muted(h.id) + '  ' + (h.verdict === 'verified' ? mint('verified') : h.verdict));
      add('    ' + clip(h.command, w - 6));
    }
  }
  if (v.scan && overview) {
    const warnings = new Set([...outputWarnings(v.scan), ...(v.plan?.warnings ?? [])]);
    for (const warning of warnings) if (warning !== v.summary) prose(warning, 2, amber);
  }
  if (v.scan && !overview) {
    const s = v.scan;
    const kind =
      s.level === 'workload'
        ? 'Source files'
        : s.level === 'profile'
          ? 'Function profile'
          : 'Where the time goes';
    group(kind);
    add('  ' + ivory(clip(s.command, w - 6)));
    if (s.callReplay) {
      const c = s.callReplay;
      prose(
        replayTitle(c.adapter) +
          ' · ' +
          c.target.name +
          ' · ' +
          (c.provided ? c.provided + ' provided' : c.recorded + ' recorded') +
          ' · ' +
          c.distinct +
          ' distinct',
        2,
      );
    }
    if (!v.plan || (win && !details))
      for (const warning of outputWarnings(s)) if (warning !== v.summary) prose(warning, 2, amber);
    if (details || !win) {
      const noun = (n: number, s: string) => n + ' ' + s + (n === 1 ? '' : 's');
      prose(
        [
          time(s.seconds) + ' baseline',
          noun(s.files, s.quick ? 'sampled file' : 'file'),
          noun(s.symbols, 'symbol'),
        ].join(' · '),
        2,
        muted,
      );
      if (s.index && (details || s.index.reused))
        prose(
          'Index   ' +
            s.index.parsed +
            ' parsed · ' +
            s.index.reused +
            ' reused · ' +
            s.index.removed +
            ' removed · ' +
            time(s.index.seconds),
          2,
          muted,
        );
      if (details && s.phases)
        prose(
          'Snapshot ' +
            time(s.phases.snapshotMs / 1000) +
            ' · Worker ' +
            time(s.phases.workerMs / 1000) +
            ' · Analysis ' +
            time(s.phases.analysisMs / 1000),
          2,
          muted,
        );
      if (s.quick)
        prose(
          'Quick scan   ·   No argument counts. Run scan again without --quick for the full map.',
          2,
          muted,
        );
      const checks = [v.execution?.build, v.execution?.typecheck, v.execution?.test].filter(Boolean);
      if (checks.length) prose('Checks   ' + checks.map((c) => c!.join(' ')).join('  /  '), 2, muted);
    }
    if (s.level === 'workload')
      for (const h of s.hot.slice(0, details ? 20 : 6)) add('  ' + clip(h.symbol.file));
    const length = w < 43 ? 0 : w < 60 ? 7 : 16;
    const sample = s.hot.filter((h) => h.self > 0).slice(0, details ? 18 : win ? 3 : 6);
    if (sample.length) add('');
    for (const h of sample) {
      const label = location(h.symbol.file, h.symbol.name, w - length - (length ? 15 : 12));
      add(
        '  ' +
          (length ? sampleBar(h.share, length) + '   ' : '') +
          pct(h.share).padStart(6) +
          '   ' +
          (h.rewrites?.length ? ivory(label) : muted(label)),
      );
      if (details && h.runtime)
        prose('Built as ' + symbolId(h.runtime) + ' (' + h.mapping + ')', length + 15, muted);
      if (!win && h.rewrites?.[0]) prose(h.rewrites[0].title, length + 15, mint);
    }
    if (!s.hot.length) prose('No project samples. Try a longer command.', 2, amber);
    const primary = s.opportunities?.[0];
    if (primary && !win && !v.plan) {
      group('First place to look  /  ' + costName(primary.kind));
      prose(primary.focus.name + '   ·   ' + primary.evidence, 2, ivory);
      prose(primary.suggestion);
      if (details || primary.kind !== 'hot-compute') prose(primary.caution, 2, muted);
    }
    const findings = s.issues
      .filter((f) => f.kind !== 'repeated-call' || !f.blockers?.length)
      .slice(0, details ? 8 : primary ? 0 : win ? 1 : 3);
    if (findings.length) add('');
    for (const i of findings) prose(i.title.replaceAll('`', ''));
    if (details) for (const note of s.notes) prose('! ' + note, 2, amber);
    else if (s.notes.length)
      prose(s.notes.length + ' profiling notes. Add --details to inspect them.', 2, amber);
  }
  if (v.architecture && (details || v.action === 'scan' || v.action === 'context' || v.action === 'plan')) {
    const focus = v.context?.opportunity.focus ?? v.plan?.focus;
    const items = v.architecture.opportunities.filter(
      (r) =>
        !focus ||
        [r.focus, ...r.related].some((s) => symbolId(s) === symbolId(focus) && s.line === focus.line),
    );
    if (items.length) group('Across functions');
    for (const row of items.slice(0, details ? 5 : 1)) {
      prose(row.title, 2, ivory);
      prose(row.evidence, 2, muted);
      prose(row.experiment, 2, mint);
      if (details) {
        prose(row.caution);
        prose(row.validation, 2, muted);
      }
    }
    if (details && items.length) for (const note of v.architecture.notes) prose(note, 2, muted);
  }
  if (v.plan && !overview) {
    const p = v.plan;
    group(
      'Options  /  ' + (p.mode === 'native' ? 'same language' : p.mode === 'port' ? 'port' : 'automatic'),
    );
    prose(symbolId(p.focus) + (p.share ? '   ' + pct(p.share) : ''), 2, ivory);
    for (const target of p.additional ?? []) prose('Also   ' + symbolId(target.focus), 2, ivory);
    if (!v.scan) prose(p.reason.replaceAll('`', ''));
    if (p.advice) prose('Agent recommendation   ' + p.advice.strategy + ' · ' + p.advice.reason, 2, mint);
    for (const [i, c] of p.choices.entries()) {
      if (!details && i >= 5) {
        prose(p.choices.length - i + ' more. Add --details to compare them.', 2, muted);
        break;
      }
      const heading = c.rewrite?.title ?? c.strategy;
      add(
        '  ' +
          (c.available ? mint(String(i + 1).padStart(2, '0')) : muted('--')) +
          '  ' +
          clip(heading, w - 10),
      );
      prose(
        [c.language, c.rewrite ? c.strategy : '', !c.available ? 'missing ' + c.tool : '']
          .filter(Boolean)
          .join(' · '),
        6,
        muted,
      );
      if (v.action === 'plan' || details) prose(c.reason, 6);
    }
    for (const note of p.warnings) prose(note, 2, amber);
  }
  const timed = results.filter((a) => a.result?.timing);
  const table = showTrials && w >= 72 && timed.length > 1;
  if (table) {
    group('Comparison  /  whole workload');
    const field = (s: string, n: number) => {
      const label = clip(s, n);
      return label + ' '.repeat(n - columns(label));
    };
    const hasResource = timed.some((a) => targetMetric(a.result?.timing));
    const nameWidth = w - 55;
    const row = (name: string, before: string, after: string, ratio: string, interval: string) =>
      '  ' +
      field(name, nameWidth) +
      ' ' +
      before.padStart(10) +
      '  ' +
      after.padStart(10) +
      '  ' +
      ratio.padStart(7) +
      '  ' +
      interval.padStart(16);
    add(muted(row('Trial', 'Before', 'After', hasResource ? 'Ratio' : 'Speedup', '95% interval')));
    for (const a of timed) {
      const t = a.result!.timing!;
      const goal = targetMetric(t);
      const resource = goal ? t.resources?.[goal] : undefined;
      const metric = goal ? resource : t;
      const ratio = goal
        ? resource && resource.after > 0
          ? resource.before / resource.after
          : undefined
        : t.speedup;
      const paint =
        a === win
          ? mint
          : a.result?.status === 'inconclusive'
            ? amber
            : a.result?.status === 'rejected'
              ? coral
              : ivory;
      add(
        paint(
          row(
            a.id + '  ' + trialName(a),
            goal ? (resource ? quantity(resource.before, resource.unit) : '—') : time(t.before),
            goal ? (resource ? quantity(resource.after, resource.unit) : '—') : time(t.after),
            ratio == null ? '—' : ratio.toFixed(2) + '×',
            metric?.low == null || metric.high == null
              ? '—'
              : metric.low.toFixed(2) + '–' + metric.high.toFixed(2) + '×',
          ),
        ),
      );
      const note =
        a === win
          ? 'Verified winner'
          : a.result?.status === 'keep'
            ? 'Passed checks'
            : (a.result?.status === 'inconclusive' ? 'Inconclusive' : 'Rejected') +
              '   ·   ' +
              why(a.result!);
      const evidence = [
        goal ? labels[goal] : hasResource ? 'Elapsed time' : '',
        metric
          ? difference(metric.before, metric.after, (n) =>
              resource ? quantity(n, resource.unit) : time(n),
            )
          : 'Unavailable',
        note,
        !details || metric?.noise == null ? '' : 'noise ' + pct(metric.noise),
        goal ? 'Time ' + time(t.before) + ' → ' + time(t.after) : '',
      ].filter(Boolean);
      prose(evidence.join('   ·   '), 4, muted);
    }
    if (hasResource) prose('Ratio = before / after for each target. Above 1× means less used.', 4, muted);
  }
  const others = results.filter((a) => a !== featured && (!table || details || !a.result?.timing));
  if (showTrials && others.length) {
    group(win ? 'Other trials' : 'Trials');
    for (const a of others) add(trial(a, v.winner, details));
  }
  if (v.workspace) add('\n  ' + bold('Edit this copy') + '\n  ' + plain(v.workspace));
  if (v.brief && details) add('\n  ' + clean(v.brief).replaceAll('\n', '\n  '));
  if (v.brief && !details) prose('The task brief is in TASK.md next to the edit folder.', 2, muted);
  if (v.diff && v.attempt) {
    const outputs = buildOutputs(v.attempt);
    if (outputs.length) prose('Build outputs included with this patch · ' + outputs.join(', '), 2, amber);
  }
  if (v.diff)
    add(
      '\n' +
        clean(v.diff)
          .split('\n')
          .map((l) => (l.startsWith('+') ? mint(l) : l.startsWith('-') ? coral(l) : l))
          .join('\n'),
    );
  if (v.report && (v.action === 'report' || details))
    add('\n  ' + bold('Report') + '  ' + muted(plain(shortenHome(v.report))));
  if (!guided && overview && (v.scan || timed.length))
    prose('Add --details for the full breakdown.', 2, muted);
  if (guided) return lines.join('\n') + '\n';
  if (v.actions?.length) {
    const all = v.action === 'inspect' || details;
    for (const a of v.actions.slice(0, all ? 10 : 1)) {
      add('');
      const tone = a.effect === 'apply' || a.effect === 'undo' ? amber : mint;
      for (const [i, part] of wrap(a.title, w - 9).entries())
        add((i ? '        ' : '  ' + muted('Next  ')) + tone(part));
      // Let the terminal soft-wrap the command. Hard line breaks break copy/paste.
      add('  ' + bold(plain(commandText(a))));
    }
  } else if (v.next) add('\n  ' + mint('→') + ' ' + bold(plain(v.next)));
  return lines.join('\n') + '\n';
}

export { spinner } from './progress.js';
