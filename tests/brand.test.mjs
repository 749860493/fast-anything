import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { spawnSync } from 'node:child_process';
import { Resvg } from '@resvg/resvg-js';
import { blockIcon, graphic, logoMode } from '../dist/brand.js';

test('the terminal graphics reproduce the original vector at every size and palette', () => {
  const svg = readFileSync('docs/assets/wordmark-gap.svg');
  for (const [name, width] of [
    ['large', 540],
    ['normal', 380],
    ['small', 260],
    ['mark', 58],
  ]) {
    const original = name === 'mark' ? readFileSync('docs/assets/mark.svg') : svg;
    const ref = new Resvg(original, { fitTo: { mode: 'width', value: width } }).render();
    const pixels = ref.pixels;
    const output = graphic(name, false);
    const header = '\x1bP0;1;0q"1;1;' + ref.width + ';' + ref.height;
    assert.ok(output.startsWith(header));
    assert.ok(output.endsWith('\x1b\\'));
    assert.match(output, /#8;2;95;94;91/);
    assert.match(output, /#16;2;100;42;17/);
    assert.match(graphic(name, true), /#8;2;7;7;7/);
    // Independently decode all sixel color planes and compare with the SVG.
    const body = output.slice(header.length, -2).replace(/(?:#\d+;2;\d+;\d+;\d+){16}/, '');
    const seen = new Uint8Array(ref.width * ref.height);
    let y = 0;
    for (const band of body.split('-')) {
      for (const plane of band.split('$').filter(Boolean)) {
        const [, shade, text] = /^#(\d+)(.*)$/.exec(plane);
        const line = text.replace(/!(\d+)(.)/g, (_, n, c) => c.repeat(Number(n)));
        assert.ok(line.length <= ref.width);
        for (let x = 0; x < line.length; x++) {
          const mask = line.charCodeAt(x) - 63;
          assert.ok(mask >= 0 && mask <= 63);
          for (let bit = 0; bit < 6; bit++)
            if (mask & (1 << bit)) seen[(y + bit) * ref.width + x] = Number(shade);
        }
      }
      y += 6;
    }
    for (let i = 0; i < seen.length; i++) {
      const coverage = Math.round((8 * pixels[4 * i + 3]) / 255);
      const orange = pixels[4 * i + 1] * 1.5 < pixels[4 * i];
      assert.equal(seen[i], coverage === 0 ? 0 : coverage + (orange ? 8 : 0), name + ' pixel ' + i);
    }
  }
});
test('graphics stay out of JSON, pipes, text mode and unsupported terminals', () => {
  assert.equal(logoMode({ FAST_ANYTHING_LOGO: 'sixel' }, false), 'plain');
  assert.equal(logoMode({ FAST_ANYTHING_LOGO: 'plain' }, true), 'plain');
  assert.equal(logoMode({ FAST_ANYTHING_LOGO: 'blocks', WT_SESSION: 'demo' }, true), 'blocks');
  assert.equal(logoMode({ TERM_PROGRAM: 'vscode', WT_SESSION: 'demo' }, true), 'blocks');
  assert.equal(logoMode({ FAST_ANYTHING_LOGO: 'sixel' }, true), 'sixel');
  const lines = blockIcon(false);
  assert.equal(lines.length, 7);
  assert.ok(lines.every((row) => stripVTControlCharacters(row).length === 16));
  for (const flags of [
    ['--help'],
    ['--help', '--json'],
    ['inspect', '--compact', '--cwd', 'examples/ts-invoices'],
  ]) {
    const r = spawnSync(process.execPath, ['dist/cli.js', ...flags], {
      encoding: 'utf8',
      env: { ...process.env, FAST_ANYTHING_LOGO: 'sixel', NO_COLOR: '', TERM: 'xterm-256color' },
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes('\x1b'));
  }
});
