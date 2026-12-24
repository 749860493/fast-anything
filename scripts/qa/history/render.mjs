import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './identity.mjs';

const style = readFileSync(join(import.meta.dirname, 'history.css'), 'utf8').trim();
const names = { zod: 'Zod', next: 'Next.js', debug: 'debug', vscode: 'VS Code' };
const modes = {
  retain: 'Keep 768 failures',
  flag: 'Read success only',
  details: 'Read error details',
  refresh: 'Update 32 files',
  create: 'Create loggers',
  progress: 'Format progress text',
};
const metrics = { time: 'Elapsed time', memory: 'Peak commitment', cpu: 'CPU time' };
const status = {
  regression: 'Over limit',
  pass: 'Passed',
  inconclusive: 'Uncertain',
  mismatch: 'Different output',
  measured: 'Recorded only',
  unavailable: 'Unavailable',
};
const issues = {
  'zod-lazy':
    'The change delayed error construction until the caller requested the details. One workload saves each failed result and reads its error. Two others check 320,000 failures without keeping them.',
  'zod-release':
    'The maintainers released captured raw issues and context after error construction. The same three workloads check whether memory falls and how much time the other paths take.',
  'cache-origin':
    'The revised code removes references from all cached parents. The timed graph uses seven expected parents. A separate probe also gives the page an unexpected parent.',
  'cache-batch':
    'A later change handles the invalidations in a batch. All four updates cover 32 files in a simulated cache of 12,000 modules. The helper is upstream TypeScript.',
  'debug-440':
    'The change allows existing loggers to react to settings. We create 100,000 disabled loggers, call each once and release it. The separate settings probe checks the new behavior.',
  'debug-740':
    'The later revision changes how enabled status is tracked. The retention probe measures 4,096 disabled loggers after collection. The snapshots span the two commits containing the fix.',
  vscode:
    'The upstream maintainers changed notebook output formatting. We compare the two functions that handle backspace and carriage return on 2,048 progress lines. This run covers decoded text only.',
};
const main = [
  [
    'zod-lazy',
    'zod-release',
    'retain',
    'memory',
    'Keep validation errors',
    'Save 768 failed validations and read each error. Compare the returned issue details.',
  ],
  [
    'cache-origin',
    'cache-batch',
    'refresh',
    'time',
    'Refresh cached files',
    'Update 32 files in a 12,000-module cache four times. Compare every remaining parent and child link.',
  ],
  [
    'debug-440',
    'debug-740',
    'create',
    'memory',
    'Release unused loggers',
    'Create 100,000 loggers with logging disabled. Call each once and drop the reference.',
  ],
];
const escape = (x) =>
  String(x)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const record = (round, id, kind = 'history') => round.records.find((e) => e.id === id && e.kind === kind);
const row = (round, id, mode, metric) =>
  record(round, id)
    .report.checks.find((c) => c.id === mode)
    .rows.find((r) => r.metric === metric);
const percent = (x) =>
  x == null
    ? '—'
    : (Math.abs(x) < 0.0005 ? '0.0' : (x < 0 ? '−' : '+') + Math.abs(x * 100).toFixed(1)) + '%';
const measure = (unit, value) =>
  value == null
    ? '—'
    : unit === 'bytes'
      ? (value / 1048576).toFixed(1) + ' MiB'
      : value < 1
        ? (value * 1000).toFixed(1) + ' ms'
        : value.toFixed(3) + ' s';
const badge = (verdict) => `<span class="pill ${verdict}">${status[verdict]}</span>`;
const ref = (study) =>
  `<a class="ref" href="https://github.com/${study.repo}/pull/${study.pr}">${names[study.driver]} #${study.pr}</a>`;
const roundName = (i) => (i === 0 ? 'A' : 'B');
const pair = (r) => measure(r.unit, r.before) + ' → ' + measure(r.unit, r.after);
function chart(label, { unit, before, after }, positive = false) {
  const max = Math.max(before, after);
  const bar = (title, v, cls) =>
    `<div class="bar-label"><span>${title}</span><strong>${measure(unit, v)}</strong></div><div class="track ${cls}" aria-hidden="true"><i style="--width:${((100 * v) / max).toFixed(2)}%"></i></div>`;
  return `<figure class="${positive ? 'positive' : ''}"><figcaption>${label}</figcaption>${bar('Before', before, '')}${bar('After', after, 'changed')}</figure>`;
}
function introCard(data, [id, fix, mode, metric, title, description]) {
  const source = (x) => data.sources.find((s) => s.id === x);
  const [a, b] = data.rounds.map((r) => row(r, id, mode, metric));
  const later = data.rounds.map((r) => row(r, fix, mode, metric));
  const [x, y] = record(data.rounds[0], id).observations;
  const [p, q] = record(data.rounds[0], fix).observations;
  const what = metric === 'memory' ? 'peak committed memory' : 'elapsed time';
  const extra = x.weak
    ? `<p class="observation note">A separate check found <strong>${x.weak.alive.toLocaleString('en-US')} → ${y.weak.alive.toLocaleString('en-US')}</strong> live ${id === 'debug-440' ? 'loggers' : 'inputs'} after garbage collection. Across the later fix the count went from ${p.weak.alive.toLocaleString('en-US')} to ${q.weak.alive.toLocaleString('en-US')}.</p>`
    : '<p class="observation note">A separate case with one additional parent changed the graph. V4 rejected that comparison before reporting any timing.</p>';
  return `<article class="card">
   <div class="sides">${ref(source(id))}<a href="#${id}" class="note">Review details ↓</a></div>
   <h3>${title}</h3>
   <p class="explain">${description}</p>
   <div><div class="num">${percent(a.change)}</div><p class="bright">${what} in A</p></div>
   ${chart('Round A · ' + status[a.status], a)}
   <div><p class="bright">Round B · ${status[b.status]}</p><p class="note">${pair(b)} <strong>(${percent(b.change)})</strong></p></div>
   <hr>
   <div><p>Later fix · ${ref(source(fix))}</p><p><strong>${percent(later[0].change)} in A · ${percent(later[1].change)} in B</strong></p></div>
   ${extra}</article>`;
}
function table(headers, rows, caption) {
  return `<div class="data" role="region" aria-label="${escape(caption)}" tabindex="0"><table><caption>${escape(caption)}</caption>
  <thead><tr>${headers.map((h) => '<th scope="col">' + escape(h) + '</th>').join('')}</tr></thead>
  <tbody>${rows.map((cells) => '<tr>' + cells.map((v, i) => `<${i ? 'td' : 'th scope="row"'} data-label="${escape(headers[i])}">${v}</${i ? 'td' : 'th'}>`).join('') + '</tr>').join('')}</tbody></table></div>`;
}
function readings(checks, i, label) {
  return checks
    .map((c) =>
      table(
        ['Metric', 'Verdict', 'Before', 'After', 'Change', '95% interval', 'Noise', 'Limit'],
        c.rows.map((r) => [
          metrics[r.metric],
          badge(r.status),
          measure(r.unit, r.before),
          measure(r.unit, r.after),
          percent(r.change),
          r.low == null ? '—' : percent(r.low) + ' to ' + percent(r.high),
          r.noise == null ? '—' : (r.noise * 100).toFixed(1) + '%',
          percent(r.limit),
        ]),
        label + ' ' + roundName(i) + ' · ' + modes[c.id] + ' · ' + status[c.status],
      ),
    )
    .join('');
}
function details(data, study) {
  const checks = data.rounds.map((r) => record(r, study.id).report);
  const follow = checks
    .map((r, i) => {
      const hot = r.diagnosis?.hotspot;
      const suggestion = r.suggestion;
      const patch =
        suggestion?.status === 'verified'
          ? 'V4 verified a suggested patch.'
          : suggestion?.reason === 'rule'
            ? 'No built-in edit matched.'
            : suggestion?.reason === 'profile'
              ? 'The profile did not support an automatic edit.'
              : suggestion
                ? 'V4 withheld its suggestion.'
                : '';
      return `<p class="note"><strong>Round ${roundName(i)}</strong> · ${status[r.status]}. ${hot ? 'The profile pointed to <code>' + escape(hot.name) + '</code>. ' : ''}${patch}</p>`;
    })
    .join('');
  const sha = (part) =>
    `<a href="https://github.com/${study.repo}/commit/${study[part].sha}">${study[part].sha.slice(0, 10)}</a>`;
  return `<details><summary>${names[study.driver]} #${study.pr} · ${modes[checks[0].checks[0].id]}</summary>
 <p id="${study.id}">${issues[study.id]}</p>
 <p class="note">Upstream ${ref(study)} · ${sha('before')} → ${sha('after')}</p>${follow}
 ${checks.map((r, i) => readings(r.checks, i, 'Round')).join('')}</details>`;
}
function trial(proof, index) {
  const label = 'Trial ' + roundName(index);
  if (proof.status !== 'keep')
    return `<div><h4>${label} · ${escape(proof.status)}</h4><p class="note">${escape(proof.reason)}</p></div>`;
  const t = proof.timing,
    r = proof.replay;
  const inconclusive = r.targets[0].counts.mutations.filter((m) => m.status === 'inconclusive').length;
  const survived = r.mutants - r.caught - inconclusive;
  return `<div><div class="num">${t.speedup.toFixed(2)}×</div><p class="bright">faster on this task · ${label}</p></div>
 ${chart('Elapsed time', { unit: 'seconds', before: t.before, after: t.after }, true)}
 <p>95% speedup interval <strong>${t.recheck.low.toFixed(2)}× to ${t.recheck.high.toFixed(2)}×</strong></p>
 <div><p>Peak commitment <strong>${pair(t.resources.memory)}</strong></p>
 <p>Peak working set <strong>${pair(t.resources.resident)}</strong></p>
 <p>CPU time <strong>${pair(t.resources.cpu)}</strong></p></div>
 <p class="note">V4 replayed ${r.recorded} recordings, including ${r.heldOut} held out from the edit. Replay caught ${r.caught} of ${r.mutants} deliberately inserted faults. ${inconclusive ? inconclusive + ' inconclusive. ' : ''}${survived ? survived + ' survived.' : ''}</p>`;
}
function repair(first, second) {
  const vs = first.id === 'vscode';
  const label = vs ? 'Agent edit · checked by V4' : 'V4 automatic edit';
  const title = vs ? 'VS Code notebook text' : 'Zod enum validation';
  const next = vs
    ? 'Handle common progress rows in one pass. Keep the existing code for repeated carriage returns and special characters.'
    : 'Build 128 numeric enum schemas and validate 1,024 inputs. V4 selected a membership check without a supplied function name.';
  const calls = vs
    ? '203,530 comparisons over 101,765 strings'
    : '49,184 parses across 4,100 enum definitions';
  const scope = vs
    ? 'The edit also passed a patch check against the complete original notebook source file.'
    : 'This targets enum construction. The retained error objects shown above are a separate issue.';
  const passed = [first, second].filter((p) => p.status === 'keep');
  const proof = passed[0];
  return `<article class="card positive"><div><p class="eyebrow">${label}</p><h3>${title}</h3></div>
 <p>${next}</p><p><strong>${passed.length} of 2 trials verified.</strong></p>
 ${trial(first, 0)}<hr>${trial(second, 1)}
 ${
   proof
     ? `<hr><p><strong>${calls}</strong> matched in each verified trial. ${scope}</p>
 <details><summary>Patch and source</summary><p class="note">Verified function<br><code>${escape(proof.focus)}</code></p><p class="note">Original revision<br><code>${proof.source}</code></p><p class="note">Exported patch SHA-256<br><code>${proof.exportHash}</code></p></details>`
     : '<p>No verified patch.</p>'
 }
 </article>`;
}
function controls(data) {
  const rows = data.sources.flatMap((s) => {
    const [a, b] = data.rounds.map((r) => record(r, s.id, 'control').report.checks);
    return a.map((c, i) => [
      names[s.driver] + ' #' + s.pr,
      modes[c.id],
      badge(c.status),
      badge(b[i].status),
    ]);
  });
  const results = data.rounds.map((r, i) => {
    const checks = data.sources.map((s) =>
      readings(record(r, s.id, 'control').report.checks, i, names[s.driver] + ' #' + s.pr + ' · control'),
    );
    return `<details><summary>Control readings · Round ${roundName(i)}</summary>${checks.join('')}</details>`;
  });
  return (
    `<details><summary>All unchanged workloads</summary>${table(['Snapshot', 'Workload', 'A', 'B'], rows, 'Only a review note changed')}</details>` +
    results.join('')
  );
}
function recount(counts) {
  const diffs = counts.flatMap((c, i) =>
    c.disagreements.map((d) => [
      roundName(i),
      d.id + ' ' + d.kind,
      modes[d.mode],
      metrics[d.metric],
      badge(d.measured),
      badge(d.exact),
    ]),
  );
  return diffs.length
    ? `<p><strong>${diffs.length} metric verdicts changed in the exact recount.</strong> The tables retain the original CLI decisions.</p>${table(['Round', 'Case', 'Task', 'Metric', 'CLI', 'Exact'], diffs, 'Sensitivity to resampling')}`
    : '<p>All measured metric verdicts agreed with the independent exact recount.</p>';
}
export function render(data, counts) {
  const [a, b] = data.rounds;
  const m = a.machine;
  const tally = (key) => counts.reduce((sum, c) => sum + c.controls[key], 0);
  const alarm = tally('regression') + tally('mismatch');
  const vs = (r) => row(r, 'vscode', 'progress', 'time');
  const tradeoff = (r) => row(r, 'zod-lazy', 'flag', 'time');
  const repeated = main.filter(([id, , mode, metric]) =>
    data.rounds.every((r) => row(r, id, mode, metric).status === 'regression'),
  ).length;
  const mismatches = data.rounds.flatMap((r) =>
    r.records.filter((e) => e.kind === 'semantics' && e.report.status === 'mismatch'),
  ).length;
  const patches = data.rounds.flatMap((r) =>
    r.records.filter((e) => e.kind === 'history' && e.report.suggestion?.status === 'verified'),
  ).length;
  const title =
    repeated === 3 ? 'V4 caught <em>three regressions.</em>' : 'Reviewing <em>seven changes.</em>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="dark">
<title>Fast Anything V4 · Historical pull requests</title>
<link rel="icon" href="../assets/logo-256.png">
<style>${style}</style>
</head>
<body id="top">
<header><nav aria-label="Report">
<a class="brand" href="#top"><img src="../assets/mark.svg" width="26" height="26" alt="">Fast Anything <em>V4</em></a>
<div class="links"><a href="#checks">Checks</a><a href="#fixes">Patches</a><a href="#method">Method</a><a href="v4-history.json" class="download" download>Raw data ↓</a></div>
</nav></header>
<main>
<div class="hero">
  <p class="eyebrow">Private preview · PR review</p>
  <h1>${title}</h1>
  <p>We tested seven changes from four open-source projects. Three tasks gave the same answers and needed more time or memory. V4 flagged <strong>${repeated} of 3</strong> in both rounds.</p>
</div>
<div class="deck focus">${main.map((s) => introCard(data, s)).join('')}</div>
<div class="follow">
  <p><strong>Why measure more than speed?</strong> On a second Zod task, reading only the success flag changed elapsed time by ${percent(tradeoff(a).change)} and ${percent(tradeoff(b).change)}. Peak memory still rose in both rounds.</p>
  <p class="note">Each pair of bars compares the same command before and after the change on Windows. Commitment is the memory Windows promises to back. Physical RAM in use can differ. The later fixes came from each project’s maintainers and have their own baselines.</p>
</div>
<section id="checks">
 <p class="eyebrow">01 / Review accuracy</p>
 <h2>What happens when nothing changes?</h2>
 <p>We repeated each workload with identical program files. We also ran two cases where the revisions intentionally give different results.</p>
 <div class="overview">
 <article><span class="num">${alarm}<span class="u"> / 22</span></span><h4>False alarms</h4><p>V4 passed ${tally('pass')} unchanged workloads and left ${tally('inconclusive')} uncertain. The sample is too small to estimate a general false alarm rate.</p></article>
 <article><span class="num">${mismatches}<span class="u"> / 4</span></span><h4>Output changes detected</h4><p>Next.js changed which parent links it removed. A debug setting changed an existing logger. Both checks stopped before timing in both rounds.</p></article>
 <article><span class="num">${patches}<span class="u"> / 14</span></span><h4>Automatic patches offered</h4><p>V4 checks for a suitable edit on a regression. The seven historical reviews ran twice. ${patches === 0 ? 'None produced a verified automatic patch.' : 'The raw data lists each patch decision.'}</p></article>
 </div>
 <div class="panel">
  <p><strong>VS Code already had a faster path.</strong> The maintainers’ own notebook change reduced the time to format 2,048 progress lines by ${Math.abs(vs(a).change * 100).toFixed(1)}% and ${Math.abs(vs(b).change * 100).toFixed(1)}%. This measures two text helpers, including command startup.</p>
  <p>See each decision below. “Passed” means the measurements stayed within the project limits. “Uncertain” means a reviewer needs more evidence.</p>
 </div>
 <div class="list">${data.sources.map((s) => details(data, s)).join('')}${controls(data)}</div>
</section>
<section id="fixes">
 <p class="eyebrow">02 / Separate optimization trials</p>
 <h2>Which edits passed verification?</h2>
 <p>Two separate experiments started from pinned source files. V4 checked each patch with project tests, recorded calls, matching output and a second calculation of the speedup. Each edit had two separate verification sessions. We reversed the order for the second pair.</p>
 <div class="pair">${data.repairs.map((p, i) => repair(p, data.repeats[i])).join('')}</div>
 <div class="follow"><p><strong>Why do some faults stay uncertain?</strong> V4 deliberately introduces small errors to test its checks. An inconclusive result means it could not tell whether the checks detected that error. A local trial can remain a candidate for human review. An automatic pull request suggestion requires every planted error to be caught.</p></div>
</section>
<section id="method">
 <p class="eyebrow">03 / Method</p>
 <h2>How to read the numbers</h2>
 <ul>
 <li><strong>Selected cases.</strong> We chose known changes after inspecting their history. We built local Git comparisons from the affected code using generated inputs. Conclusions apply to these commands on this machine. No claim covers an entire app or a customer deployment.</li>
 <li><strong>Same work.</strong> We compare the exact output and run an independent fixture test on both revisions. Zod and debug also have separate weak-reference probes with explicit garbage collection. These object counts come from the probes.</li>
 <li><strong>Repeatability.</strong> Each measured review uses nine original runs, nine unchanged controls and nine candidate runs. We report medians. A second round reversed the project order. An earlier development run helped check the drivers and is excluded from the two rounds on this build.</li>
 <li><strong>Limits set before each run.</strong> The review allows 15% more elapsed time and 20% more peak commitment. Next.js and debug also allow 25% more CPU time. CPU is informational elsewhere. Unavailable readings carry no numeric claim.</li>
 <li><strong>Uncertainty.</strong> The CLI flags increases only when the lower end of its 95% interval exceeds both the limit and control noise. We also computed the exact distribution of the ratio of two independently resampled medians from the saved runs.</li>
 </ul>
 <div class="panel">${recount(counts)}</div>
 <div class="list"><details><summary>Environment and reproduction</summary>
 <p class="note">Windows ${escape(m.arch)} · ${escape(m.cpu)} · ${(m.memoryBytes / 2 ** 30).toFixed(1)} GiB · Node ${escape(m.node)} · esbuild ${escape(m.esbuild)} · V4 ${escape(m.version)}</p>
 <p class="note">Round A began ${escape(m.started)}. Round B began ${escape(b.machine.started)}.</p>
 <p class="note">Evidence JSON SHA-256<br><code>${digest(JSON.stringify(data, null, 2) + '\n')}</code></p>
 <p class="note">Worker SHA-256<br><code>${escape(m.workerSha256)}</code></p>
 <p class="note">Check the saved results with <code>node scripts/qa/history/report.mjs --verify</code>. For reruns see the <a href="../../scripts/qa/history/README.md">study instructions</a>. <a href="v4-history.json">Open the raw evidence</a> for source hashes, measurements, separate probes, patch records and test counts.</p>
 </details></div>
</section></main>
<footer><span>Fast Anything V4 · Local evidence</span><a href="#top">Back to top ↑</a></footer>
</body></html>\n`;
}

// GitHub renders Markdown inline. Keep the summary and the offline charts on the same data.
export function markdown(data, counts) {
  const [a, b] = data.rounds;
  const values = (id, mode, metric) => [a, b].map((r) => row(r, id, mode, metric));
  const link = (id) => {
    const s = data.sources.find((e) => e.id === id);
    return '[' + names[s.driver] + ' #' + s.pr + '](https://github.com/' + s.repo + '/pull/' + s.pr + ')';
  };
  const tickets = main.map(([id, , mode, metric, title]) => {
    const [x, y] = values(id, mode, metric);
    return (
      '| ' +
      [
        link(id),
        title,
        metrics[metric],
        pair(x) + ' (' + percent(x.change) + ')',
        pair(y) + ' (' + percent(y.change) + ')',
        status[x.status] + ' / ' + status[y.status],
      ].join(' | ') +
      ' |'
    );
  });
  const later = main.map(([id, fix, mode, metric]) => {
    const [x, y] = values(fix, mode, metric);
    const probe = (study) => record(a, study).observations.map((o) => o.weak?.alive);
    const weak =
      id === 'cache-origin'
        ? ''
        : ` The separate retention probe counted ${probe(id).join(' → ')} live objects across the earlier change and ${probe(fix).join(' → ')} across this fix.`;
    return (
      '- ' +
      link(fix) +
      ' changed ' +
      metrics[metric].toLowerCase() +
      ' by **' +
      percent(x.change) +
      '** and **' +
      percent(y.change) +
      '**.' +
      weak
    );
  });
  const [x, y] = values('vscode', 'progress', 'time');
  const sum = (key) => counts.reduce((n, r) => n + r.controls[key], 0);
  const total = counts.reduce((n, r) => n + r.disagreements.length, 0);
  const offered = data.rounds.flatMap((r) =>
    r.records.filter((e) => e.kind === 'history' && e.report.suggestion?.status === 'verified'),
  ).length;
  const edits = data.repairs.flatMap((first, i) =>
    [first, data.repeats[i]].map((p, index) => {
      const t = p.timing;
      const name =
        (p.id === 'vscode' ? 'VS Code notebook text' : 'Zod enum validation') + ' · ' + roundName(index);
      const by = p.id === 'vscode' ? 'Coding agent' : 'Fast Anything';
      if (p.status !== 'keep') return '| ' + [name, by, '—', p.status, '—', '—', '—'].join(' | ') + ' |';
      const tests =
        p.id === 'vscode'
          ? p.validation.comparisons.toLocaleString('en-US') + ' comparisons'
          : p.validation.parses.toLocaleString('en-US') + ' parses';
      return (
        '| ' +
        [
          name,
          by,
          measure('seconds', t.before) + ' → ' + measure('seconds', t.after),
          t.speedup.toFixed(2) + '×',
          pair(t.resources.memory),
          tests,
          p.replay.caught +
            ' / ' +
            p.replay.mutants +
            (p.replay.caught === p.replay.mutants
              ? ''
              : ' (' +
                p.replay.targets[0].counts.mutations.filter((m) => m.status === 'inconclusive').length +
                ' uncertain)'),
        ].join(' | ') +
        ' |'
      );
    }),
  );
  return [
    '# What V4 caught in historical pull requests',
    '',
    'Fast Anything reviewed selected code from seven changes to four open-source projects. We ran each comparison twice on one Windows machine, reversing the order the second time. These results cover the tasks below. The projects are independent of Fast Anything.',
    '',
    '[Open the offline report](v4-history.html) · [Raw JSON](v4-history.json) · [Reproduce the study](../../scripts/qa/history/README.md)',
    '',
    '## Same output, higher cost',
    '',
    '| Change | Task | Metric | Round A | Round B | Verdict A / B |',
    '| --- | --- | --- | --- | --- | --- |',
    ...tickets,
    '',
    'The Zod task kept 768 failed validation results. The Next.js task refreshed 32 files in a simulated cache of 12,000 modules four times. The debug task created 100,000 disabled loggers and dropped its references. Windows commitment measures the memory Windows promises to back. Physical memory use may differ.',
    '',
    '## What happened after the maintainers changed the code',
    '',
    ...later,
    '- ' +
      link('vscode') +
      ' changed elapsed time by **' +
      percent(x.change) +
      '** and **' +
      percent(y.change) +
      '** on 2,048 lines of notebook output.',
    '',
    'Each upstream fix has its own baseline. The percentages describe individual measurements. A reviewer can inspect every metric, including uncertain verdicts, in the offline report.',
    '',
    '## Controls and limitations',
    '',
    '- **' +
      (sum('regression') + sum('mismatch')) +
      ' false alarms in 22 unchanged workload checks.** ' +
      sum('pass') +
      ' passed and ' +
      sum('inconclusive') +
      ' were uncertain. This small, selected sample gives no general false alarm rate.',
    '- **4 of 4 behavior differences detected.** A new logger setting and a cache graph with another parent produced different results in both rounds. Each comparison stopped before reporting speed.',
    '- **' +
      offered +
      ' verified automatic patches in 14 historical reviews.** Detecting a regression does not guarantee a safe rewrite.',
    '- Each timed comparison uses nine original runs, nine unchanged controls and nine candidate runs. Medians include startup. The independent exact recount changed ' +
      total +
      ' metric verdicts. The offline report preserves the CLI decisions.',
    '',
    '## Two separate edits, tested twice',
    '',
    '| Task | Edit by | Elapsed time | Speedup | Peak commitment | Independent check | Planted faults caught |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...edits,
    '',
    'The automatic Zod edit speeds up enum construction. It does not repair the separate error-retention issue. The agent used an independent edit for ordinary VS Code progress text. V4 checked each in private copies. An automatic pull request suggestion requires every planted fault to be caught. A local trial can still be considered by a reviewer. Trial B repeated both experiments in reverse order.',
    '',
    'Run `node scripts/qa/history/report.mjs --verify` to check the saved evidence offline.',
    '',
  ].join('\n');
}
