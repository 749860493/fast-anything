import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const language = process.argv[2];
if (!['sv', 'vhd'].includes(language)) throw new Error('Choose sv or vhd');

const mode = process.env.FAST_ANYTHING_MODE;
const samples = [
  [0, 0],
  [1, 2],
  [127, 128],
  [255, 1],
  [1, 255],
  [255, 255],
];
const pairs =
  mode === 'replay'
    ? readFileSync(0, 'utf8')
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line))
    : samples;
if (
  pairs.length > 48 ||
  !pairs.every(
    (p) => Array.isArray(p) && p.length === 2 && p.every((x) => Number.isInteger(x) && x >= 0 && x <= 255),
  )
)
  throw new Error('Expected pairs of unsigned bytes');

// Both benches consume the same decimal rows and emit one sum per row.
function simulate() {
  const cwd = mkdtempSync(join(tmpdir(), 'fa-hdl-'));
  const run = (tool, args) => execFileSync(tool, args, { cwd, encoding: 'utf8', timeout: 30000 });
  try {
    const files = ['adder.' + language, 'bench.' + language];
    for (const file of files) copyFileSync(new URL(file, import.meta.url), join(cwd, file));
    writeFileSync(join(cwd, 'vectors.txt'), pairs.map((pair) => pair.join(' ')).join('\n') + '\n');
    if (language === 'sv') {
      run('iverilog', ['-g2012', '-s', 'bench', '-o', 'bench.vvp', ...files]);
      return run('vvp', ['bench.vvp']);
    }
    run('ghdl', ['-a', '--std=08', ...files]);
    return run('ghdl', ['--elab-run', '--std=08', 'bench']);
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
  }
}

const lines = simulate().trimEnd().split(/\r?\n/);
if (lines.length !== pairs.length || lines.some((s) => !/^\d+$/.test(s) || Number(s) > 511))
  throw new Error('Expected one nine-bit sum per vector');
const sums = lines.map(Number);
if (mode === 'record' || mode === 'replay') {
  pairs.forEach((args, i) =>
    console.log(
      JSON.stringify({
        ...(mode === 'record' ? { args } : {}),
        value: sums[i],
        after: args,
      }),
    ),
  );
} else {
  console.log('Carry-outs', sums.filter((n) => n > 255).length);
}
