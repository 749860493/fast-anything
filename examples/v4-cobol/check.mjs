import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mode = process.env.FAST_ANYTHING_MODE;
// Subtotal in cents, followed by pickup (0), standard (1) or express (2).
const orders =
  mode === 'replay'
    ? readFileSync(0, 'utf8')
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line))
    : [
        [1299, 0],
        [7500, 1],
        [540, 2],
        [4500, 0],
      ];
if (
  orders.length > 48 ||
  !orders.every(
    (row) =>
      Array.isArray(row) &&
      row.length === 2 &&
      Number.isInteger(row[0]) &&
      row[0] >= 0 &&
      row[0] <= 999999 &&
      [0, 1, 2].includes(row[1]),
  )
)
  throw new Error('Expected [subtotal cents, delivery code]');

const rows = orders.map(([cents, code]) => String(cents).padStart(6, '0') + code);
const input = [String(rows.length).padStart(2, '0'), ...rows, ''].join('\n');
const cwd = mkdtempSync(join(tmpdir(), 'fa-invoice-'));
try {
  const program = process.platform === 'win32' ? 'invoice.exe' : 'invoice';
  copyFileSync(new URL('invoice.cob', import.meta.url), join(cwd, 'invoice.cob'));
  execFileSync('cobc', ['-free', '-x', '-o', program, 'invoice.cob'], { cwd, timeout: 30000 });
  const output = execFileSync(join(cwd, program), [], { cwd, input, encoding: 'utf8', timeout: 10000 });
  const lines = output.trimEnd().split(/\r?\n/);
  if (lines.length !== orders.length || lines.some((line) => !/^\d{7}$/.test(line)))
    throw new Error('Expected one seven-digit charge per order');
  if (mode === 'record' || mode === 'replay') {
    orders.forEach((args, i) =>
      console.log(
        JSON.stringify({
          ...(mode === 'record' ? { args } : {}),
          value: Number(lines[i]),
          after: args,
        }),
      ),
    );
  } else {
    console.log(
      'Invoice total in cents',
      lines.reduce((sum, line) => sum + Number(line), 0),
    );
  }
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
}
