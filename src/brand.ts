import { inflateRawSync } from 'node:zlib';
import { graphics, mark } from './brand.generated.js';

export type RenderMode = 'sixel' | 'blocks' | 'plain';
export function logoMode(env: NodeJS.ProcessEnv, colors: boolean): RenderMode {
  if (!colors || env.FAST_ANYTHING_LOGO === 'plain') return 'plain';
  if (env.FAST_ANYTHING_LOGO === 'blocks' || env.TMUX || env.STY) return 'blocks';
  if (env.FAST_ANYTHING_LOGO === 'sixel' || env.TERM?.includes('sixel')) return 'sixel';
  if (
    process.platform === 'win32' &&
    env.WT_SESSION &&
    !env.TERM_PROGRAM &&
    !env.TERM?.startsWith('screen')
  )
    return 'sixel';
  return 'blocks';
}
function color(index: number, light: boolean) {
  const paper = light ? 250 : 12;
  const ink = index > 8 ? [255, 106, 43] : light ? [18, 18, 18] : [243, 240, 231];
  const opacity = index > 8 ? (index - 8) / 8 : index / 8;
  return ink.map((channel) => Math.round(paper + (channel - paper) * opacity));
}
// The vector raster is compressed before shipping. Color dependent pixels
// use the original brand colors and a small set of blended edge shades.
export function graphic(size: keyof typeof graphics, light: boolean) {
  const image = graphics[size];
  const palette = Array.from(
    { length: 16 },
    (_, i) =>
      '#' +
      (i + 1) +
      ';2;' +
      color(i + 1, light)
        .map((c) => Math.round((100 * c) / 255))
        .join(';'),
  ).join('');
  return (
    '\x1bP0;1;0q' +
    image.size +
    palette +
    inflateRawSync(Buffer.from(image.data, 'base64')).toString('ascii') +
    '\x1b\\'
  );
}

export function blockIcon(light: boolean) {
  const fg = (n: number) => (n ? '\x1b[38;2;' + color(n, light).join(';') + 'm' : '\x1b[39m');
  const bg = (n: number) => (n ? '\x1b[48;2;' + color(n, light).join(';') + 'm' : '\x1b[49m');
  const lines: string[] = [];
  for (let row = 1; row < mark.length - 1; row += 2) {
    let result = '';
    for (let i = 0; i < mark[row]!.length; i++) {
      const a = parseInt(mark[row]![i]!, 17);
      const b = parseInt(mark[row + 1]![i]!, 17);
      result +=
        a && b ? fg(a) + bg(b) + '▀' : a ? fg(a) + bg(0) + '▀' : b ? fg(b) + bg(0) + '▄' : bg(0) + ' ';
    }
    lines.push(result + '\x1b[0m');
  }
  return lines;
}
