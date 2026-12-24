import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { chromium } from 'playwright-core';

const executablePath = process.env.CHROME_PATH;
assert.ok(
  executablePath && isAbsolute(executablePath),
  'Set CHROME_PATH to a local Chrome or Chromium executable.',
);
const replay = process.env.FAST_ANYTHING_MODE === 'replay';
const viewports = replay
  ? readFileSync(0, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
  : [[1280, 800]];
for (const args of viewports) {
  assert.ok(
    Array.isArray(args) &&
      args.length === 2 &&
      args.every((n) => Number.isInteger(n) && n >= 1 && n <= 8192),
    'Expected a viewport in CSS pixels',
  );
}

const css = readFileSync('results.css', 'utf8');
const fixture = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<main class="results" aria-label="Train departures">
  <article>Milano Centrale<strong>08:25</strong></article>
  <article>Torino Porta Nuova<strong>09:10</strong></article>
</main>`;

// A new headless process uses a disposable profile. Reuse it for this batch.
const browser = await chromium.launch({
  executablePath,
  headless: true,
  chromiumSandbox: true,
  args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  const page = await browser.newPage({ offline: true, javaScriptEnabled: false, serviceWorkers: 'block' });
  await page.setContent(fixture);
  // Insert the stylesheet as text. No script or style load event is needed.
  await page.evaluate((text) => {
    const sheet = document.createElement('style');
    sheet.textContent = text;
    document.head.append(sheet);
  }, css);
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    const value = await page.evaluate(() => {
      const grid = document.querySelector('.results');
      const style = getComputedStyle(grid);
      const cards = Array.from(grid.children, (card) => {
        const { x, y, width, height } = card.getBoundingClientRect();
        return [x, y, width, height];
      });
      return {
        display: style.display,
        tracks: style.gridTemplateColumns,
        gap: style.gap,
        padding: style.padding,
        timeColor: getComputedStyle(grid.querySelector('strong')).color,
        overflow: document.documentElement.scrollWidth > innerWidth,
        cards,
      };
    });
    if (replay) console.log(JSON.stringify({ value, after: [width, height] }));
    else if (process.argv.includes('--test')) {
      assert.equal(value.display, 'grid');
      assert.equal(value.overflow, false);
      assert.deepEqual(value.cards, [
        [24, 24, 606, 96],
        [650, 24, 606, 96],
      ]);
    } else console.log(JSON.stringify(value));
  }
} finally {
  await browser.close();
}
