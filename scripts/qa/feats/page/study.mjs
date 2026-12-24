// Runs in the offline benchmark page. All content is stored in this file.
const $ = (s) => document.querySelector(s);
const { data: d, exact } = JSON.parse($('#evidence').textContent);
const names = { vscode: 'VS Code', networkx: 'NetworkX', pygments: 'Pygments', zod: 'Zod' };
const repos = {
  vscode: 'microsoft/vscode',
  networkx: 'networkx/networkx',
  pygments: 'pygments/pygments',
  zod: 'colinhacks/zod',
};
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const external = (href, label) =>
  `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(label)} ↗</a>`;
const num = (n, k = 0) => n.toLocaleString('en-US', { minimumFractionDigits: k, maximumFractionDigits: k });
const median = (a) => a.toSorted((x, y) => x - y)[Math.floor(a.length / 2)];
const mean = (a) => a.reduce((s, n) => s + n, 0) / a.length;
const pct = (n, digits = 1) => num(n * 100, digits) + '%';
const ratio = (n) => num(n, 2) + '×';
const mb = (n) => num(n / 1e6, 2) + ' MB';
const el = (name, s) => {
  $(name).innerHTML = s;
};
const check = (s) => `<div class="chip">${s}</div>`;
const detail = (title, s) => `<details><summary>${title}</summary><div class="more">${s}</div></details>`;
const eyebrow = (s) => `<div class="eyebrow">${s}</div>`;
const source = (p) => 'https://github.com/' + repos[p] + '/tree/' + d[p].commit;
const args = new URLSearchParams(location.search);
let project = Object.hasOwn(names, args.get('project')) ? args.get('project') : 'vscode';
let metric = ['time', 'cpu', 'memory'].includes(args.get('metric')) ? args.get('metric') : 'time',
  selected = 0,
  mode = 'service',
  downloads = '100000',
  price = '';
const link = $('#download');
link.href = URL.createObjectURL(
  new Blob([JSON.stringify(d, null, 2) + '\n'], { type: 'application/json' }),
);

function content(id) {
  const s = d[id];
  switch (id) {
    case 'zod':
      return {
        title: 'Automatic optimization in Zod',
        scope:
          'Build 128 numeric enum schemas and validate 1,024 inputs. V4 found the function and wrote the edit with its built-in optimizer.',
        checked: '766 Zod tests passed on both versions',
        note: 'Zod repeatedly searched a list of numbers. V4 built a lookup set once, preserving the original treatment of NaN. No agent supplied a patch or chose a function.',
        detail:
          'The command starts Node and the TypeScript loader, creates numeric enums of 128, 512, 2,048 and 4,096 entries, tests eight inputs per schema and prints a checksum. The inputs are synthetic. Applications that build a schema once may see little change.',
        checks:
          'All 28 recorded calls and eight generated cases agreed. Replay caught three of three planted errors. The same 766 classic V4 tests passed in 67 files and all 11 generated TypeScript declarations matched.',
        extra:
          'A separate comparison covered 4,100 enum definitions and 49,184 validation results, including duplicates, signed zero, numeric keys and NaN.',
        command: 'node scripts/qa/feats/zod/reproduce.mjs',
        digest: s.sha256,
      };
    case 'vscode':
      return {
        title: 'Search and rank file paths',
        scope:
          '68 queries against 22,589 real paths. The scorer ran 1,536,052 times, including every miss.',
        checked: 'All scores, positions and ordering match',
        note: 'The first automatic edit sped up a helper. An agent then changed the scoring algorithm to skip positions that cannot win. Both trials used the same queries and paths.',
        detail:
          'Each run starts Node, loads TypeScript, reads the path list, folds case, scores every path, sorts the hits and hashes the ordered results. The 68 queries simulate typed prefixes and direct searches. This measures a batch of path searches. It excludes editor startup, rendering, history and UI latency.',
        checks:
          '390,421 hits. Every score tuple, highlighted position and miss matched a separate reference. Both versions passed 41 upstream tests with one existing skip. A separate test compared 271,335 calls including Unicode and nonzero offsets.',
        extra:
          'Built-in trial' +
          ' · ' +
          ratio(s.automatic.speedup) +
          ' (' +
          num(s.automatic.before, 3) +
          ' s → ' +
          num(s.automatic.after, 3) +
          ' s). ' +
          'Only the second trial appears in the main chart. It used a separate whole-command comparison with its own baseline.',
        command: 'node scripts/qa/feats/vscode/reproduce.mjs --sparse --runs 11',
        digest: s.sha256,
      };
    case 'networkx':
      return {
        title: 'Map research collaborations',
        scope:
          'Read the Stanford AstroPh archive, calculate clustering for 18,772 authors across 198,110 links, then write the full report.',
        checked: 'All 366,474 output bytes match',
        note: 'The agent counted each triangle once and updated all three participants. This path handles unweighted, full, undirected graphs. Other calls keep the original logic.',
        detail:
          'The workload starts Python and reads a compressed edge list. It builds the graph, computes one clustering coefficient per author and the average, writes JSON and prints its checksum. Only AstroPh was timed in the main trial.',
        checks:
          'Both versions passed all 63 selected upstream tests and doctests. A separate implementation checked 33,986 graphs. A second Stanford archive, GrQc, produced an identical report for 5,242 authors. An exploratory run there showed little benefit.',
        extra:
          external('https://snap.stanford.edu/data/ca-AstroPh.html', 'Stanford SNAP · AstroPh') +
          ' &nbsp; ' +
          external('https://snap.stanford.edu/data/ca-GrQc.html', 'GrQc'),
        command: 'node scripts/qa/feats/networkx/reproduce.mjs --runs 11',
        digest: s.cases[0].sha256,
      };
    default:
      return {
        title: 'Highlight a large JavaScript file',
        scope:
          'Convert the 806,098-byte Lodash test suite to HTML using the Pygments command line, from Python startup to the final byte.',
        checked: 'All 5,961,146 output bytes match',
        note: 'An agent grouped compatible patterns into a single ordered regular expression. Unsupported patterns use the existing matcher. Compiling a group can cost more on shorter inputs.',
        detail:
          'Only test/test.js from Lodash is timed. The complete CLI run includes reading, tokenization, HTML formatting and writing stdout. These timings do not generalize to every language or file size.',
        checks:
          'Separate checks on the same file hashes passed 237 selected upstream tests on each version. Eleven byte comparisons covered 17,296,245 bytes of HTML and token output.',
        extra: external(
          'https://github.com/lodash/lodash/blob/' + s.corpus + '/test/test.js',
          'Lodash · test/test.js',
        ),
        command: ['prepare', 'check', 'verify --runs 11']
          .map((step) => 'python -B scripts/qa/feats/pygments/run.py ' + step)
          .join('\n'),
        digest: s.cases[0].sha256,
      };
  }
}

function chart() {
  const time = d[project].measured;
  const data = metric === 'time' ? time : time[metric];
  const unit = (x) => (metric === 'memory' ? num(x / 1048576, 1) + ' MiB' : num(x, 3) + ' s');
  const labels = ['Original', 'Control', 'Trial'];
  const keys = ['base', 'control', 'trial'];
  const top = Math.max(...Object.values(data.samples).flat()) * 1.04;
  const rows = data.samples.base.map((_, i) => keys.map((k) => data.samples[k][i]));
  const label = (i) =>
    'Sample ' + (i + 1) + ' · ' + rows[i].map((x, j) => labels[j] + ' ' + unit(x)).join('  /  ');
  const buttons = {
    time: 'Elapsed',
    cpu: 'CPU time',
    memory: 'Peak memory',
  };
  const saving = 1 - data.after / data.before;
  el(
    '#plot',
    `<div class="metric"><span class="label">${'11 runs each'}</span>
    <div class="switch" aria-label="${'Measurement'}" role="group">${Object.entries(buttons)
      .map(([k, v]) => `<button data-metric="${k}" aria-pressed="${metric === k}">${v}</button>`)
      .join('')}</div></div>
    <dl class="legend">${keys.map((key, i) => `<div><dt><span class="key ${key}"></span>${labels[i]}</dt><dd>${unit(median(data.samples[key]))}</dd></div>`).join('')}</dl>
    <div class="chart" role="group" aria-label="${'Samples'}">${rows.map(([a, b, c], i) => `<button type="button" class="barset" data-i="${i}" aria-label="${label(i)}" aria-pressed="${selected === i}"><span class="bar" style="--h:${(a / top) * 100}%"></span><span class="bar trial" style="--h:${(c / top) * 100}%"></span><span class="mark" style="--n:${b / top}"></span><span class="index">${i + 1}</span></button>`).join('')}</div>
    <div class="hint" id="peek"></div>
    <p class="fine"><strong>${'Median change'}</strong> &nbsp; <span class="delta">${saving > 0 ? '−' : '+'}${pct(Math.abs(saving))}</span> &nbsp; · &nbsp; ${metric === 'memory' ? 'Committed memory across the Windows process group' : metric === 'cpu' ? 'Process job CPU' : 'Full command'}</p>`,
  );
  function show(i) {
    $('#peek').textContent = label(i);
    document
      .querySelectorAll('.barset')
      .forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.i) === i)));
  }
  show(selected);
  document.querySelectorAll('.barset').forEach((b) => {
    b.onpointerenter = () => show(Number(b.dataset.i));
    b.onfocus = b.onclick = () => {
      selected = Number(b.dataset.i);
      show(selected);
    };
  });
  $('.chart').onpointerleave = () => show(selected);
  document.querySelectorAll('[data-metric]').forEach(
    (b) =>
      (b.onclick = () => {
        metric = b.dataset.metric;
        chart();
        $('[data-metric="' + metric + '"]').focus({ preventScroll: true });
      }),
  );
}
function timing() {
  const data = d[project],
    m = data.measured;
  const study = content(project);
  const title = 'Faster code. Same results.';
  el(
    '#timing',
    `<div class="hero"><div>${eyebrow('Performance studies')}<h1>${title}</h1>
    <p class="lead">${'V4 optimized Zod automatically. For VS Code, NetworkX and Pygments, AI agents wrote the changes. V4 checked the output and timed each complete command.'}</p></div>
    <div class="stamp"><b>${'16 DEC 2026'}</b>WINDOWS x64 · ${esc(d.version)}</div></div>
    <div class="board"><div class="studies" role="group" aria-label="${'Project'}">${Object.keys(names)
      .map(
        (id, i) =>
          `<button type="button" data-study="${id}" aria-pressed="${project === id}"><span class="num">0${i + 1}</span><span>${names[id]}</span><b>${ratio(d[id].measured.speedup)}</b></button>`,
      )
      .join('')}</div>
    <div class="panel"><div class="result" aria-live="polite">
    <div class="label">${names[project]} ${data.version} &nbsp; / &nbsp; ${'Speedup'}</div>
    <strong class="hero-val">${num(m.speedup, 2)}<small>×</small></strong>
    <div class="tag">${'95% interval'} &nbsp; ${ratio(m.low)} – ${ratio(m.high)}</div>
    <h3>${study.title}</h3><p>${study.scope}</p>${check(study.checked)}</div><div class="plot" id="plot"></div></div>
    <div class="note"><p><strong>${'The change'}</strong> &nbsp; ${study.note}</p></div>
    ${detail(
      'Checks, source and reproduction',
      `<p>${study.detail}</p><p>${study.checks}</p><p>${study.extra}</p>
    <div class="actions">${external(source(project), names[project] + ' · ' + data.commit.slice(0, 8))}</div>
    <div class="digest">${'Output'} SHA-256 &nbsp; ${study.digest}</div>
    <p>${'From a built V4 checkout with the pinned inputs in place. See the project guide in'} <code>scripts/qa/feats/${project}/</code></p><pre>${study.command}</pre>`,
    )}
    </div>`,
  );
  chart();
  document.querySelectorAll('[data-study]').forEach(
    (b) =>
      (b.onclick = () => {
        project = b.dataset.study;
        timing();
        $('[data-study="' + project + '"]').focus({ preventScroll: true });
      }),
  );
}

function leak() {
  const data = d.debug;
  const variants = data.results.filter((row) => row.mode === mode && row.variant.startsWith('4.'));
  const curves = variants.map((r) =>
    Array.from({ length: 11 }, (_, i) => mean(r.samples.map((s) => s.changeSinceWarmupBytes[i]))),
  );
  const top = Math.max(...curves.flat()) * 1.08;
  const coords = (curve) => curve.map((y, i) => [i * 54 + 6, 172 - (165 * y) / top]);
  el(
    '#memory',
    `<div class="split"><div>${eyebrow('Memory retention / debug')}
  <h2>${'14 tests passed. Memory still grew.'}</h2>
  <p>${'We reproduced a historical leak by creating a new logger for each operation. Fast Anything flagged repeated growth in debug 4.2.0. With the upstream fix in 4.3.0, the trend stayed below the detection threshold.'}</p>
  <p>${'A separate reachability check found 500 of 500 loggers still alive in the original version and zero in the fixed one.'}</p>
  <div class="actions">${external('https://github.com/debug-js/debug/issues/678', 'Original report')}${external('https://github.com/debug-js/debug/commit/2b49ba575c21d510c0f4e6fae381705d36378309', 'Upstream fix')}</div></div>
  <div class="board"><dl class="legend">${variants.map((r, i) => `<div><dt><span class="key ${i ? 'trial' : ''}"></span>debug ${r.variant}</dt><dd>+${mb(r.meanGrowthBytes)}</dd></div>`).join('')}</dl>
    <div class="figure"><svg viewBox="0 0 552 184" role="img" aria-label="${'Mean memory growth after garbage collection over 5,000 operations'}">
    ${[12, 52, 92, 132, 172].map((y) => `<path stroke="#363c39" stroke-width="1" d="M6 ${y}H546"/>`).join('')}
    ${curves
      .map((curve, i) => {
        const points = coords(curve),
          color = i ? '#ff783f' : '#e2e4dc';
        return `<polyline stroke="${color}" fill="none" stroke-width="3.1" stroke-linejoin="round" points="${points.map((v) => v.join(',')).join(' ')}"/>${points.map(([x, y], j) => `<circle cx="${x}" cy="${y}" r="3.6" fill="${color}"><title>${num(j * 500)} · ${num(curve[j] / 1000, 1)} kB</title></circle>`).join('')}`;
      })
      .join('')}</svg>
    <div class="plotkeys"><span>0</span><span>${num(2500)}</span><span>${num(5000)} ${mode === 'service' ? 'requests' : 'calls'}</span></div></div>
    <div class="metric" style="margin-top:19px"><div class="switch" role="group" aria-label="${'Workload'}"><button data-mode="service" aria-pressed="${mode === 'service'}">HTTP</button><button data-mode="function" aria-pressed="${mode === 'function'}">${'Function'}</button></div><div class="tag">${'Mean of 4 processes'}</div></div>
    <p class="fine" style="margin-top:14px">${'Heap growth after garbage collection, relative to 500 warmup operations. The 128 KiB threshold applies to fitted growth. Slower leaks can go undetected.'}</p>
  </div></div>`,
  );
  document.querySelectorAll('[data-mode]').forEach(
    (b) =>
      (b.onclick = () => {
        mode = b.dataset.mode;
        leak();
        $('[data-mode="' + mode + '"]').focus({ preventScroll: true });
      }),
  );
}

function calc() {
  const { gzip, mixed } = d.monaco;
  const n = Number(downloads);
  const rate = Number(price.replace(',', '.'));
  const valid = /^\d+$/.test(downloads) && Number.isSafeInteger(n) && n > 0 && n <= 1e12;
  const priced = price.trim().length > 0;
  const good =
    !priced ||
    (/^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(price.trim()) &&
      Number.isFinite(rate) &&
      rate >= 0 &&
      rate <= 1e6);
  $('#downloads').setAttribute('aria-invalid', String(!valid));
  $('#price').setAttribute('aria-invalid', String(!good));
  if (!valid || !good) {
    $('#saving').textContent = 'Use 1 to 10¹² whole downloads and a price from 0 to 10⁶.';
    return;
  }
  const transfer = ((gzip.transferBytes - mixed.transferBytes) * n) / 1e9;
  const delta = transfer * rate;
  el(
    '#saving',
    `<b>${transfer < 0.001 ? '&lt; ' + num(0.001, 3) : num(transfer, 3)} GB</b> ${'less than gzip'}<small>${priced ? 'Estimated transfer saving' + ' · ' + (delta > 0 && delta < 0.01 ? '&lt; ' + num(0.01, 2) : num(delta, 2)) + ' ' + 'currency units' : 'Enter your own rate to estimate the transfer saving.'}</small>`,
  );
}
function delivery() {
  const m = d.monaco;
  const costSaving = 1 - m.mixed.transferBytes / m.gzip.transferBytes;
  el(
    '#delivery',
    `<div class="split"><div>${eyebrow('Monaco Editor / ' + m.version)}
  <h2>${pct(costSaving)} ${'less data than gzip'}</h2>
  <p>${'V4 tested each of Monaco’s 141 web files. It chose Brotli for 127, kept gzip for one and counted 13 at full size. Each compressed file decoded to the original bytes.'}</p>
  <p>${'Assumes gzip on demand and a client that accepts Brotli. Keeping the originals and the new files takes '}<strong>${mb(m.mixed.storedBytes)}</strong>. ${'The installed app stays the same size.'}</p>
  <div class="actions">${external('https://github.com/microsoft/monaco-editor', 'Monaco Editor')}${external('https://www.npmjs.com/package/monaco-editor/v/' + m.version, 'npm · ' + m.version)}</div></div>
  <div class="board"><div class="label">${'Complete distribution / one transfer'}</div>
  ${[
    ['Uncompressed', m.originalBytes],
    ['gzip · 9', m.gzip.transferBytes],
    ['Brotli · 6', m.brotli.transferBytes],
    ['V4 · per file', m.mixed.transferBytes],
  ]
    .map(
      ([label, bytes], i) =>
        `<div class="track ${i === 3 ? 'best' : ''}"><div>${label}<b>${mb(bytes)}</b></div><i style="--w:${(bytes / m.originalBytes) * 100}%"></i></div>`,
    )
    .join('')}
  <div class="fields"><div class="field"><label for="downloads">${'Full downloads'}</label><input id="downloads" type="text" inputmode="numeric" maxlength="13" autocomplete="off"></div>
  <div class="field"><label for="price">${'Your price / GB'}</label><input id="price" type="text" inputmode="decimal" maxlength="17" autocomplete="off" placeholder="${'Optional'}"></div></div>
  <output id="saving" for="downloads price" aria-live="polite"></output>
  <p class="fine">${'1 GB = 1 billion bytes. Every download includes all files. No cache hits, storage charges, request fees or free allowances. Actual page loads may fetch a subset.'}</p>
  </div></div>`,
  );
  $('#downloads').value = downloads;
  $('#price').value = price;
  $('#downloads').oninput = (e) => {
    downloads = e.target.value;
    calc();
  };
  $('#price').oninput = (e) => {
    price = e.target.value;
    calc();
  };
  calc();
}
function limits() {
  const { frame2: f, directGpu: g } = d.blender;
  el(
    '#limits',
    `${eyebrow('Quality checks')}<h2>${'What we left out'}</h2>
    <article><h3><span>BLENDER / CLASSROOM</span>${'One channel in one pixel'}</h3>
    <div><p>${'A two-frame render with persistent scene data changed blue from 24 to 25 at pixel (9, 130) in frame two. Repeated original renders also varied. We could not attribute the change, so we excluded the timing.'}</p>
    <p class="fine" style="margin-top:12px">${'A separate still-image check observed 21 processes. The sampled VRAM peak of '}${num(median(g.vramBytes) / 1048576, 1)} MiB ${'covers the main process only. No GPU saving is claimed.'}</p>
    <div class="actions">${external('https://www.blender.org/download/demo-files/', 'Classroom · Christophe Seux')}</div></div></article>
    <article><h3><span>NETWORKX / ASTROPH</span>${'The first attempt used more memory'}</h3>
    <p>${'The first change ran '}${ratio(d.history[0].speedup)} ${'as fast but raised peak memory by '}${pct(d.history[0].memoryRatio - 1)}. ${'That exceeded the 10% limit. The final version avoids a second graph-sized lookup structure.'}</p></article>
    <article><h3><span>PYGMENTS / VS CODE</span>${'Three runs were inconclusive'}</h3>
    <p>${'The initial Pygments and automatic VS Code trials did not clear the noise threshold. We retained the early results in the data file and repeated the comparisons with 11 runs per group.'}</p></article>`,
  );
}

function method() {
  const env = d.environment;
  const command =
    'Each study uses a pinned open source revision and a specific workload. The built-in optimizer edited Zod. Agents supplied the other three changes in private copies. Fast Anything ran the original, a second unchanged copy and the edited version in the same comparison.';
  const timing =
    'The speedup is the median original duration divided by the median trial duration. Each group has 11 samples. The chart shows samples by index within each group. The control is the unchanged code measured again. The lower bound of the 95% bootstrap interval must exceed both control noise and the 3% minimum time saving.';
  const math =
    'V4 used 2,000 resamples. A separate calculation counted the exact probability of each possible median using binomial coefficients. It checked the ratios again without random sampling. These intervals describe variation within this machine and workload.';
  const checks = Object.keys(names)
    .map(
      (id) =>
        `<p><strong>${names[id]}</strong> &nbsp; ${ratio(exact[id].low)} – ${ratio(exact[id].high)}</p>`,
    )
    .join('');
  const cost =
    'Peak memory measures committed memory for the Windows process job. CPU is aggregate process time. Lower CPU time or memory in these samples is descriptive. Elapsed time was the primary objective. The results are workload-specific and do not establish energy or cloud savings.';
  const setup =
    'Use a built V4 checkout and the preparation steps in each study directory. The JSON file contains the measured samples, version pins and checksums. Only run workloads from trusted sources.';
  el(
    '#method',
    `<div class="split"><div>${eyebrow('Method')}<h2>${'How to read the numbers'}</h2><p>${command}</p>
  <div class="actions"><a href="${esc(link.href)}" download="fast-anything-v4-evidence.json">${'Download evidence'} ↓</a></div></div>
  <div>${detail('Timing and controls', `<p>${timing}</p><p>${cost}</p>`)}
  ${detail('Independent confidence check', `<p>${math}</p>${checks}`)}
  ${detail('Test machine', `<p>Windows x64 · ${esc(env.cpu)} · ${env.ramGiB} GiB RAM · ${esc(env.gpu)}</p><p>Node ${esc(env.node)} · tsx ${esc(env.loader)} · ${esc(env.python)} · Blender ${esc(d.blender.version)}</p><p>Fast Anything ${esc(d.version)} · ${esc(d.date)}</p>`)}
  ${detail(
    'Run the studies',
    `<p>${setup}</p><pre>scripts/qa/feats/{vscode,networkx,pygments,leak,monaco,blender}/README.md</pre><p>${'After staging the source and input files'}</p><pre>${Object.keys(
      names,
    )
      .map((key) => content(key).command)
      .join(
        '\n',
      )}\nnode scripts/qa/feats/leak/reproduce.mjs --http\nnode scripts/qa/feats/monaco/reproduce.mjs</pre>`,
  )}
  </div></div>`,
  );
}
let scanMode = 'full',
  indexState = 'warm';
function scanner() {
  const v4 = 'v4-' + indexState;
  const labels = {
    zod: 'Zod',
    'date-fns': 'date-fns',
    immer: 'Immer',
    marked: 'Marked',
    vue: 'Vue',
    tailwind: 'Tailwind CSS',
    lodash: 'Lodash',
    moment: 'Moment',
    networkx: 'NetworkX',
    pygments: 'Pygments',
    click: 'Click',
    vscode: 'VS Code',
  };
  const rows = d.scanner.projects.map((p) => {
    const r = p[scanMode],
      a = median(r.v3),
      b = median(r[v4]);
    return { name: labels[p.id], a, b, saved: 1 - b / a };
  });
  const savings = rows.map((r) => r.saved).sort((a, b) => a - b);
  const middle = mean(savings.slice(5, 7));
  const control = (name, selected, options) =>
    `<div class="switch">${options.map(([k, label]) => `<button type="button" data-${name}="${k}" aria-pressed="${k === selected}">${label}</button>`).join('')}</div>`;
  const explanation =
    'We compared three runs per scanner and mode in 12 pinned repositories. V3 and V4 matched the expected output and identified a named function in all 216 scans. Each project carries the same weight.';
  const scope =
    'Times include CLI startup, a private project copy, profiling and the JSON result. They measure Fast Anything itself. A cold index starts empty. A repeat can reuse the previous V4 scan. OS caches stayed enabled and the repeat followed the first scan. Small differences may be noise.';
  el(
    '#scanner',
    `<div class="scan-head"><div>${eyebrow('Fast Anything / V3 vs V4')}
  <h2>${'How fast is the scanner?'}</h2></div>
  <div class="scan-options">${control('scan', scanMode, [
    ['full', 'Full'],
    ['quick', 'Quick'],
  ])}
  ${control('index', indexState, [
    ['cold', 'First scan'],
    ['warm', 'Repeat'],
  ])}</div></div>
  <div class="board"><div class="scan-intro"><div aria-live="polite"><b>${pct(middle)}</b><span>${'Median time saved'}</span></div><p>${explanation}</p></div>
  <div class="scan-list"><div class="scan-row scan-caption"><span>${'Project'}</span><span>V3</span><span>V4</span><span>${'Saved'}</span></div>
  ${rows.map((r) => `<div class="scan-row"><span>${esc(r.name)}</span><span>${num(r.a / 1000, 3)} s</span><span>${num(r.b / 1000, 3)} s</span><span><i style="width:${Math.max(0, 100 * r.saved)}%"></i>${pct(r.saved)}</span></div>`).join('')}</div>
  <div class="note"><p>${scope}</p></div></div>`,
  );
  for (const tag of ['scan', 'index']) {
    document.querySelectorAll('[data-' + tag + ']').forEach(
      (button) =>
        (button.onclick = () => {
          const value = button.dataset[tag];
          if (tag === 'scan') scanMode = value;
          else indexState = value;
          scanner();
          $('[data-' + tag + '="' + value + '"]').focus({ preventScroll: true });
        }),
    );
  }
}
function display() {
  document.title = 'Benchmark studies' + ' · Fast Anything V4';
  link.setAttribute('aria-label', 'Download raw evidence as JSON');
  link.textContent = innerWidth < 761 ? 'JSON ↓' : 'Raw data ↓';
  el(
    '#nav',
    [
      ['timing', 'Timings'],
      ['memory', 'Memory'],
      ['delivery', 'Download'],
      ['scanner', 'V3 / V4'],
      ['method', 'Method'],
    ]
      .map(([id, label]) => `<a href="#${id}">${label}</a>`)
      .join(''),
  );
  timing();
  leak();
  delivery();
  scanner();
  limits();
  method();
  el(
    'footer',
    `<span>Fast Anything V4 &nbsp; / &nbsp; ${'Independent benchmarks. Project names identify the software tested.'}</span><a href="#top">${'Back to top'} ↑</a>`,
  );
}
display();
