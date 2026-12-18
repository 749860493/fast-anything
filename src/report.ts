import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { trialName, uncertainTiming } from './meta.js';
import { distribution, distributionStyle } from './report-timing.js';
import { opportunity, priorities, costName, outputWarnings } from './insights.js';
import { atomic, clean } from './system.js';
import { symbolId, type Attempt, type Session } from './model.js';
const esc = (x: unknown) =>
  clean(String(x))
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const ms = (seconds: number) => (seconds * 1000).toFixed(1) + ' ms';
const pct = (n: number) => (n * 100).toFixed(1) + '%';
const style = `
:root{color-scheme:dark;--text:#f4f1ed;--muted:#a19f9d;--line:#343332;--orange:#ff7448;--green:#73e0b7}
*{box-sizing:border-box}body{margin:0 auto;padding:32px 5vw 80px;max-width:1260px;background:#141516;color:var(--text);font:15px/1.5 system-ui,sans-serif}
header,section>div:first-child,.row{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
header{padding-bottom:22px;border-bottom:1px solid var(--line);font-size:18px;font-weight:650;letter-spacing:-.7px}b.logo{color:var(--orange);font-size:23px}
code,.label,small,th,button,td{font:13px/1.5 ui-monospace,Consolas,monospace}
code{overflow-wrap:anywhere}small,th,.label,p{color:var(--muted)}small,.label,th{font-size:11px;letter-spacing:1.5px;text-transform:uppercase}
h1{font-size:clamp(34px,6vw,78px);line-height:1.04;letter-spacing:-.065em;margin:12px 0 20px;overflow-wrap:anywhere}h2{font-weight:550;letter-spacing:-.8px;font-size:23px}
section{margin-top:42px;border-top:1px solid var(--line);padding-top:6px}
.hero{margin-top:52px;display:grid;grid-template-columns:2fr 1fr;gap:32px;align-items:end}
em{display:block;color:var(--green);font:600 clamp(42px,8vw,95px)/1 system-ui;letter-spacing:-.07em}
.badge{color:var(--green)}.badge:before{content:'●  '}.num{color:var(--orange);margin-right:12px}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap}th,td{text-align:left;padding:14px 15px 14px 0;border-bottom:1px solid #2a2a2a}td{font-size:14px}.good{color:var(--green)}.bad{color:var(--orange)}
.track{background:#242628;height:10px;overflow:hidden;flex:1;min-width:110px}.track i{display:block;height:100%;background:var(--orange)}
.row{margin:14px 0}.row code{width:32%;min-width:180px}.row span{font:13px ui-monospace,monospace;width:80px;text-align:right}
details{border-bottom:1px solid var(--line);padding:16px 0}summary{cursor:pointer}summary:hover,button:hover{color:white}button{background:transparent;color:var(--muted);border:1px solid #444;border-radius:6px;padding:5px 12px;cursor:pointer}
html{scroll-padding-top:18px}nav{display:flex;gap:8px 24px;flex-wrap:wrap;margin-top:18px}
nav a{font-size:14px;color:var(--muted);text-decoration:none;padding:4px 0;border-bottom:1px solid var(--line)}
nav a:hover,nav a:focus-visible{color:var(--text);border-color:var(--orange)}
.hero>div{min-width:0}.hero h1{font-size:clamp(32px,5vw,68px)}.hero em{font-size:clamp(38px,6vw,78px)}
.hero .neutral{color:var(--text)}.hero .tentative,.tentative{color:#f7bd63}.hero .stopped{color:#ff936d}
.hero p{margin:8px 0 0}.hero .command{display:block;color:#ceccc5}
code,td,em{font-variant-numeric:tabular-nums}.verdict{font-weight:550}
#trials{scroll-margin:15px}.raw{word-spacing:3px;font-size:13px}.raw strong{font-family:system-ui;word-spacing:normal;color:var(--text)}
.result-note{color:var(--text);font-size:15px;margin-top:0}
[hidden]{display:none!important}
#stack{display:flex;flex-direction:column-reverse;gap:2px;min-height:42px}.level{position:relative;height:29px}.frame{position:absolute;height:29px;overflow:hidden;white-space:nowrap;padding:5px 7px;border-radius:3px;text-align:left;background:#e26036;color:#1b100b;border:none}.frame:hover,.frame:focus{filter:brightness(1.2);color:#161616}
footer{margin-top:50px;color:#94918f;font:12px ui-monospace,monospace}p{overflow-wrap:anywhere}

:root{--text:#f3f0e7;--orange:#ff6a2b;--muted:#aaa9a4}
header svg{width:205px;max-width:60vw;height:auto}
.results{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:22px;border-block:1px solid var(--line);margin:28px 0;padding:24px 0}
.results strong{display:block;color:var(--text);font-size:15px;margin-top:8px;font-weight:540;overflow-wrap:anywhere}
article{margin:18px 0;padding:3px 0 3px 16px;border-left:2px solid var(--orange);overflow-wrap:anywhere}
article>code{color:var(--text);font-size:14px}article div{color:var(--muted);font-size:14px}
article p{margin:6px 0;color:var(--text)}article .tested{color:var(--green)}
:focus-visible{outline:2px solid var(--orange);outline-offset:3px}
@media(max-width:850px){.results{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:550px){.results{gap:15px;margin:18px 0;padding:16px 0}.results strong{font-size:14px;margin-top:3px}
nav{gap:6px 16px}.hero p{font-size:14px}section{margin-top:30px}
header{gap:8px;padding-bottom:15px}.results small{font-size:10px}}
@media(max-width:320px){.results{grid-template-columns:1fr}}
@media print{nav{display:none}body{background:white;color:black}header svg{background:#121212;padding:10px}p,small,th,code,.results strong,article>code,article p,article div{color:#222}section{break-inside:avoid}button{display:none}.track{print-color-adjust:exact}}

@media(max-width:700px){.hero{grid-template-columns:1fr;margin-top:28px;gap:22px}.hero h1{font-size:clamp(29px,8vw,42px)}.row code{width:100%}header small{font-size:10px}body{padding-top:16px}}
`;
// Only sampled names and durations enter the chart. Always encode '<' before placing JSON in HTML.
const chart = `
const root={name:'All samples',time:0,kids:new Map()};
for(const [frames,t] of JSON.parse(document.getElementById('samples').textContent)){
 let node=root;node.time+=t;
 for(const name of frames){
  if(!node.kids.has(name))node.kids.set(name,{name,time:0,kids:new Map(),parent:node});
  node=node.kids.get(name);node.time+=t;
 }
}
const canvas=document.getElementById('stack'), detail=document.getElementById('detail');
let current=root;
function show(node){detail.textContent=node.name+'    /    '+(node.time*1000).toFixed(2)+' ms    /    '+(100*node.time/root.time).toFixed(1)+'% of displayed samples'}
function draw(n){
 current=n;canvas.replaceChildren();if(!root.time){detail.textContent='No stack samples available';return}
 show(n);
 function frame(node,left,depth){
  const w=node.time*100/n.time;if(w<0.18)return;
  if(!canvas.children[depth]){const layer=document.createElement('div');layer.className='level';canvas.append(layer)}
  const btn=document.createElement('button');btn.className='frame';btn.style.left=left+'%';btn.style.width='calc('+w+'% - 1px)';
  btn.style.background='hsl('+(12+depth*4%28)+' 85% '+(58+depth%4*4)+'%)';
  btn.textContent=node.name;btn.title=node.name;btn.onfocus=btn.onmouseenter=()=>show(node);btn.onmouseleave=()=>show(current);btn.onclick=()=>draw(node);
  canvas.children[depth].append(btn);
  for(const child of [...node.kids.values()].sort((a,b)=>b.time-a.time)){frame(child,left,depth+1);left+=child.time*100/n.time}
 }
 frame(n,0,0)
}
document.getElementById('reset').onclick=()=>draw(root);
document.getElementById('up').onclick=()=>draw(current.parent||root);
draw(root)
`;

function targetDetails(a: Attempt) {
  const evidence = a.result?.replay?.targets ?? [];
  return [{ focus: a.focus, runtime: a.runtime, rewrite: a.choice.rewrite }, ...(a.additional ?? [])]
    .map((row) => {
      const name = symbolId(row.focus);
      const counts = evidence.find((x) => x.source === name)?.counts;
      const built = row.runtime ? `<div>Executed as <code>${esc(symbolId(row.runtime))}</code></div>` : '';
      const explanation =
        a.implementation === 'custom' || a.implementation === 'editor'
          ? 'Custom implementation. Review the saved patch for the exact change.'
          : (row.rewrite?.reason ?? a.choice.reason);
      const proof = counts
        ? `<div class="tested">${counts.recorded} recorded calls · ${counts.heldOut} held out · ${counts.generated} generated${counts.skipped ? ' · ' + counts.skipped + ' skipped' : ''}</div>`
        : '';
      return `<article><code>${esc(name)}</code>${built}<p>${esc(explanation)}</p>${proof}</article>`;
    })
    .join('');
}
function summary(s: Session, trial: Attempt | undefined, verified: boolean) {
  const replay = trial?.result?.replay,
    checks = trial?.result?.checks ?? [];
  const values = trial?.result?.timing;
  const current = s.applied
    ? 'Applied ' + s.applied
    : s.undone
      ? 'Original files restored'
      : verified
        ? 'Ready for review'
        : trial?.result
          ? 'Patch withheld'
          : 'Original files unchanged';
  const lead =
    trial?.implementation === 'custom' || trial?.implementation === 'editor'
      ? 'Custom change to ' + trial.focus.name
      : (trial?.choice.rewrite?.title ?? trial?.choice.strategy);
  const narrative = !trial
    ? ''
    : trial.additional?.length
      ? `${trial.additional.length + 1} functions changed together`
      : lead;
  const columns = [
    ['Status', current],
    [
      'Project checks',
      checks.length
        ? checks.join(', ')
        : trial?.result?.checks
          ? 'None configured'
          : trial?.result
            ? 'No result available'
            : 'Awaiting verification',
    ],
    [
      'Call replay',
      replay
        ? (replay.generated + replay.recorded).toLocaleString('en-US') + ' calls checked'
        : trial?.result?.level === 'workload'
          ? 'Whole command only'
          : trial?.result
            ? 'No replay evidence'
            : 'Awaiting verification',
    ],
    ['Peak memory', values?.memoryRatio ? values.memoryRatio.toFixed(2) + '× original' : 'Unavailable'],
  ];
  const steps = trial ? targetDetails(trial) : '';
  return {
    facts: `<div class="results">${columns.map(([label, body]) => `<div><small>${esc(label)}</small><strong>${esc(body)}</strong></div>`).join('')}</div>`,
    change: narrative ? `<section id="change"><h2>${esc(narrative)}</h2>${steps}</section>` : '',
  };
}

export function report(s: Session, dir: string, winner?: string) {
  const a = s.attempts.find((a) => a.id === winner && a.result?.status === 'keep' && a.result.timing);
  const featured = a ?? s.attempts.at(-1);
  const measured = featured?.result?.timing;
  const t = a?.result?.timing;
  const summaryView = summary(s, featured, !!a);
  const state = featured?.result?.status;
  const label = a
    ? 'Verified gain'
    : state === 'inconclusive'
      ? 'Inconclusive'
      : state === 'rejected'
        ? 'Rejected'
        : featured
          ? 'Prepared'
          : 'Baseline';
  const uncertain = uncertainTiming(featured?.result);
  const note = uncertain
    ? uncertain.promising
      ? 'The median improved. Variation between runs leaves the gain uncertain.'
      : 'The improvement did not clear the required margin.'
    : featured?.result?.reason.split('\n')[0];
  const tone = a
    ? 'badge'
    : state === 'inconclusive'
      ? 'tentative'
      : state === 'rejected'
        ? 'stopped'
        : 'neutral';
  const title = basename(s.root);
  const mark = readFileSync(new URL('../docs/assets/wordmark-gap.svg', import.meta.url), 'utf8').trim();
  const digest = createHash('sha256').update(chart).digest('base64');
  const before = measured?.before ?? s.scan.seconds;
  const opportunities =
    s.scan.level === 'workload'
      ? []
      : priorities(s.scan)
          .slice(0, 3)
          .map((h) => opportunity(s.scan, h));
  const scope = s.scan.quick
    ? 'Quick scan. Only sampled files were mapped. Call counts and shared dependencies may be missing.'
    : '';
  const analysis = opportunities
    .map(
      (
        o,
        i,
      ) => `<details${i === 0 ? ' open' : ''}><summary>${esc(o.focus.name)} &nbsp; · &nbsp; ${esc(costName(o.kind))}</summary>
    <article><code>${esc(o.focus.file)} · line ${esc(o.focus.line)}</code><div>${esc(o.evidence)}</div>
    <p>${esc(o.suggestion)}</p><div>${esc(o.caution)}</div></article></details>`,
    )
    .join('');
  const track = (title: string, value: number, ratio: number) =>
    `<div class="row"><code>${esc(title)}</code><div class="track"><i style="width:${Math.max(0, Math.min(100, ratio * 100))}%"></i></div><span>${ms(value)}</span></div>`;
  const rows = s.attempts
    .map((x) => {
      const r = x.result,
        t = r?.timing;
      return `<tr><td>${esc(x.id)}</td><td>${esc(trialName(x))}</td><td class="verdict ${r?.status === 'keep' ? 'good' : r?.status === 'inconclusive' ? 'tentative' : r ? 'bad' : ''}">${a?.id === x.id ? 'winner' : r?.status === 'keep' ? 'verified' : esc(r?.status ?? 'prepared')}</td><td>${t ? ms(t.before) : '—'}</td><td>${t ? ms(t.after) : '—'}</td><td>${t ? t.speedup.toFixed(2) + '×' : '—'}</td><td>${t ? t.low.toFixed(2) + ' – ' + t.high.toFixed(2) : '—'}</td><td>${t ? pct(t.noise) : '—'}</td><td>${t?.memoryRatio?.toFixed(2) ?? '—'}</td></tr>`;
    })
    .join('');
  const details = s.attempts
    .map((x) => {
      const r = x.result,
        p = r?.replay;
      return `<details><summary>${esc(x.id + '  /  ' + symbolId(x.focus) + '  /  ' + trialName(x))}</summary><p>${esc(uncertainTiming(r)?.message ?? r?.reason ?? 'Awaiting implementation or verification')}</p> ${r?.observed ? `<p>Standard output ${esc(r.observed.stdout)} · ${r.observed.files} output files · ${r.observed.state} state checks</p>` : ''}${p ? `<code>${p.recorded} recorded (${p.heldOut} held out) · ${p.generated} generated · ${p.skipped} skipped · ${p.caught}/${p.mutants} planted bugs caught · ${r?.writes} observed writes · ${esc(r?.checks?.join(', ') || 'no project checks configured')}</code>` : ''}${
        r?.timing
          ? Object.entries(r.timing.samples)
              .map(
                ([k, v]) =>
                  '<p class="raw"><strong>' +
                  esc(k === 'trial' ? 'Candidate' : k === 'control' ? 'Control' : 'Original') +
                  '</strong> · <code>' +
                  v.map(ms).join('   ') +
                  '</code></p>',
              )
              .join('')
          : ''
      }${x.id !== featured?.id ? targetDetails(x) : ''}${(x.previous ?? [])
        .map((old) => {
          const time = old.result.timing;
          return (
            '<p>Earlier check · ' +
            esc(old.result.status) +
            (time ? ' · ' + time.samples.base.length + ' runs per side · noise ' + pct(time.noise) : '') +
            ' · ' +
            esc(uncertainTiming(old.result)?.message ?? old.result.reason) +
            '</p>'
          );
        })
        .join('')}</details>`;
    })
    .join('');
  const doc = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'">
<title>${esc(title)} · Fast Anything</title><style>${style}${distributionStyle}</style>
<header>${mark}<small>Performance report  &nbsp; / &nbsp;  ${esc(s.created.slice(0, 10))}</small></header>
<div class="hero"><div><small>${esc(title)} &nbsp; / &nbsp; ${esc(s.scan.workload === 'adhoc' ? 'Custom command' : s.scan.workload)}</small><h1>${esc(featured?.additional?.length ? 'Combined changes' : (featured?.focus.name ?? 'Profile'))}</h1><code class="command">${esc(s.scan.command)}</code></div>
<div><small class="${tone}">${label}</small>
<em class="${a ? '' : tone}">${measured ? measured.speedup.toFixed(2) + '×' : ms(before)}</em>
<p>${t ? ms(t.before - t.after) + ' saved per run' : measured ? 'Measured ratio · no verified winner' : featured ? 'Original time · no verified winner' : 'Original time · no changes tested'}</p></div></div>
${summaryView.facts}
${note && !a ? `<p class="result-note">${esc(note)}</p>` : ''}
<p>${s.scan.level === 'workload' ? 'Whole-workload evidence only. Source files are unranked. No per-call replay or write trace.' : s.scan.level === 'profile' ? 'Function profile with whole-workload verification. No per-call replay or write trace.' : 'Function replay and whole-workload verification.'}</p>
${outputWarnings(s.scan)
  .map((w) => '<p><strong>' + esc(w) + '</strong></p>')
  .join('')}
<nav aria-label="Report sections"><a href="#runtime">Runtime</a>
${summaryView.change ? '<a href="#change">Change</a>' : ''}
${s.attempts.length ? '<a href="#trials">Trial details</a>' : ''}
${analysis ? '<a href="#opportunities">Where to look</a>' : ''}
${s.scan.flame.length ? '<a href="#flames">Flame graph</a>' : ''}
<a href="#sources">${s.scan.level === 'workload' ? 'Source files' : 'Self time'}</a></nav>
<div id="runtime">
${
  measured
    ? distribution(measured, !!a)
    : `<section><div><h2><small class="num">01</small>Elapsed time</h2><small>${s.scan.files} files · ${s.scan.symbols} symbols</small></div>
${track('Original', before, 1)}
<p>Baseline timing excludes profiler runs.</p></section>`
}
</div>
${summaryView.change}
${analysis ? `<section id="opportunities"><h2>Where to look</h2><p>These observations describe the original code.</p>${scope ? '<p>' + esc(scope) + '</p>' : ''}${analysis}</section>` : ''}
<section id="trials" ${s.attempts.length ? '' : 'hidden'}><div><h2><small class="num">02</small>Trials</h2><small>${s.attempts.length} ${s.attempts.length === 1 ? 'candidate' : 'candidates'}</small></div>
<div class="scroll"><table><thead><tr>${['ID', 'Strategy', 'Verdict', 'Before', 'After', 'Speed', '95% interval', 'Noise', 'RSS ×'].map((k) => '<th>' + k + '</th>').join('')}</tr></thead><tbody>${rows}</tbody></table></div>${details}</section>
<section id="flames" ${s.scan.flame.length ? '' : 'hidden'}><div><h2><small class="num">${s.attempts.length ? '03' : '02'}</small>Flame graph</h2><div><button id="up">Up</button> <button id="reset">Reset</button></div></div><p>Click a frame to zoom into its callees. Width shows its share of the displayed samples.</p>
<div id="stack"></div><p id="detail"></p></section>
<section id="sources"><div><h2><small class="num">0${2 + Number(!!s.attempts.length) + Number(!!s.scan.flame.length)}</small>${s.scan.level === 'workload' ? 'Source candidates' : 'Self time'}</h2><small>${s.scan.level === 'workload' ? 'No attribution' : 'Profiled run'}</small></div>
${s.scan.hot
  .slice(0, 8)
  .map((h) =>
    s.scan.level === 'workload'
      ? '<p><code>' + esc(h.symbol.file) + '</code></p>'
      : track(symbolId(h.symbol), h.self, h.share),
  )
  .join('')}</section>
<footer>${esc(s.id)} · Observations apply to this workload and these cases. They cannot establish equivalence for all inputs.</footer>
<script id="samples" type="application/json">${JSON.stringify(s.scan.flame).replaceAll('<', '\\u003c')}</script><script>${chart}</script></html>`;
  const path = join(dir, 'report.html');
  atomic(path, doc);
  atomic(
    join(dir, 'report.json'),
    JSON.stringify(
      {
        schema: 1,
        session: s.id,
        winner: a?.id,
        featured: featured?.id,
        level: s.scan.level,
        workload: s.scan.command,
        sources: s.scan.hot.slice(0, 12),
        quick: !!s.scan.quick,
        stdoutChecks: s.scan.stdoutChecks,
        stdoutPolicy: s.scan.stdoutPolicy,
        warnings: outputWarnings(s.scan),
        opportunities,
        attempts: s.attempts,
      },
      null,
      2,
    ),
  );
  // Entities keep punctuation literal without exposing delimiters to the table parser.
  const md = (str: string) =>
    esc(str.replace(/\r\n?|\n/g, ' ')).replace(
      /[\\|`*~[\]]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu,
      (ch) => '&#' + ch.charCodeAt(0) + ';',
    );
  atomic(
    join(dir, 'PROOF.md'),
    [
      '# Fast Anything · ' + md(title),
      '',
      'Workload  ' + md(s.scan.command),
      ...outputWarnings(s.scan).map((w) => '> ' + md(w)),
      ...(featured
        ? [
            '',
            ...[featured.focus, ...(featured.additional ?? []).map((h) => h.focus)].map(
              (h) => '- ' + md(symbolId(h)) + ' (line ' + h.line + ')',
            ),
            '',
            'Project checks  ' +
              md(
                featured.result?.checks?.join(', ') ||
                  (featured.result?.checks ? 'none configured' : 'no result available'),
              ),
            ...(featured.result?.observed
              ? [
                  '',
                  'Standard output ' +
                    featured.result.observed.stdout +
                    ' · ' +
                    featured.result.observed.files +
                    ' output files · ' +
                    featured.result.observed.state +
                    ' state checks',
                ]
              : []),
            '',
          ]
        : []),
      s.scan.level === 'workload' || s.scan.level === 'profile'
        ? 'Whole-workload verification. No per-call replay or write trace.'
        : 'Function replay and whole-workload verification.',
      '',
      t
        ? '**' + t.speedup.toFixed(2) + '×**  ' + ms(t.before) + ' → ' + ms(t.after) + '  ·  ' + winner
        : 'No verified winner.',
      '',
      '| Trial | Strategy | Status | Evidence |',
      '|---|---|---|---|',
      ...s.attempts.map((x) => {
        const p = x.result?.replay,
          t = x.result?.timing;
        return (
          '| ' +
          x.id +
          ' | ' +
          md(trialName(x)) +
          ' | ' +
          (x.result?.status ?? 'prepared') +
          ' | ' +
          (p && t
            ? p.recorded +
              ' recorded, ' +
              p.generated +
              ' generated, ' +
              t.speedup.toFixed(2) +
              '× (95% interval ' +
              t.low.toFixed(2) +
              '–' +
              t.high.toFixed(2) +
              '×), noise ' +
              pct(t.noise)
            : t
              ? 'Whole workload · ' + t.speedup.toFixed(2) + '× · ' + md(x.result?.reason ?? '')
              : md(x.result?.reason ?? 'Pending')) +
          (uncertainTiming(x.result) ? ' · ' + md(uncertainTiming(x.result)!.message) : '') +
          ' |'
        );
      }),
      '',
      ...(opportunities.length
        ? [
            '## Where to look',
            '',
            ...(scope ? [scope, ''] : []),
            ...opportunities.flatMap((o) => [
              '- ' + md(symbolId(o.focus)) + ' (line ' + o.focus.line + ') · ' + md(o.evidence),
              '  ' + md(o.suggestion) + ' ' + md(o.caution),
            ]),
            '',
          ]
        : []),
      'Results apply to this workload and the tested inputs.',
      '',
    ].join('\n'),
  );
  return path;
}
