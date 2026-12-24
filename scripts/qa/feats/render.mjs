// Make a portable, offline preview. No network calls, publishing or tracking.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { validate } from './validate.mjs';
const docs = resolve(import.meta.dirname, '../../../docs');
const read = (f) => readFileSync(f, 'utf8').replaceAll('\r\n', '\n').trimEnd();
const file = resolve(docs, 'benchmarks/v4-real.html');

export function renderPage(data) {
  const exact = validate(data);
  const css = read(resolve(import.meta.dirname, 'page/study.css'));
  const js = read(resolve(import.meta.dirname, 'page/study.mjs'));
  const logo = read(resolve(docs, 'assets/wordmark-gap.svg'));
  const json = JSON.stringify({ data, exact }).replaceAll('<', '\\u003c');
  const hash = createHash('sha256').update(js).digest('base64');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; connect-src 'none'">
<title>Benchmark studies · Fast Anything V4</title>
<meta name="description" content="Full-command timings, resource measurements, rejected trials and raw samples from Fast Anything V4.">
<style>${css}</style>
</head>
<body>
<header><div class="wrap top"><a class="brand" href="#top" aria-label="Fast Anything">${logo}</a><span class="edition">V4</span><nav id="nav"></nav><div class="tools"><a class="download" id="download" download="fast-anything-v4-evidence.json">JSON ↓</a></div></div></header>
<main id="top" class="wrap">
<noscript>Enable JavaScript for the interactive report. The complete sample set is also provided as v4-real.json.</noscript>
<section id="timing"></section>
<section id="memory"></section>
<section id="delivery"></section>
<section id="scanner"></section>
<section id="limits"></section>
<section id="method"></section>
<footer></footer>
</main>
<script type="application/json" id="evidence">${json}</script>
<script>${js}</script>
</body></html>
`;
}
if (import.meta.main) {
  const page = renderPage(JSON.parse(read(resolve(docs, 'benchmarks/v4-real.json'))));
  writeFileSync(file, page);
  console.log('Built docs/benchmarks/v4-real.html', Buffer.byteLength(page), 'bytes');
}
