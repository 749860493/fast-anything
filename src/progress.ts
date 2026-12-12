import { ansi, width, plain, clip, columns, bar, coral, mint, muted, ivory } from './terminal.js';

type Phase =
  | 'Snapshot'
  | 'Build'
  | 'Map'
  | 'Profile'
  | 'Analyze'
  | 'Edit'
  | 'Check'
  | 'Replay'
  | 'Benchmark'
  | 'Result';
function phase(message: string): Phase | undefined {
  if (
    /^(Snapshotting|Reading project|Saving the working|Creating the isolated|Package script)/i.test(message)
  )
    return 'Snapshot';
  if (/^Building the baseline/.test(message)) return 'Build';
  if (/^(mapping |connecting imports)/i.test(message)) return 'Map';
  if (/^(measuring |clean run |warm-up run|run under the probe|counting the calls)/i.test(message))
    return 'Profile';
  if (/^(analyzing |resolving generated|checking measured|reviewing the measured)/i.test(message))
    return 'Analyze';
  if (/^(preparing |editor )/i.test(message)) return 'Edit';
  if (
    /^(checking patch|creating the verification|creating the reference|baseline checks|candidate checks|comparing observed|establishing clean|whole-workload comparison)/i.test(
      message,
    )
  )
    return 'Check';
  if (
    /^(replaying |checking generated|checking sensitivity|generated cases|[0-9]+ recorded)/i.test(message)
  )
    return 'Replay';
  if (/^benchmark /i.test(message)) return 'Benchmark';
  if (/^a\d+ · (keep|rejected|inconclusive)/.test(message)) return 'Result';
}
const elapsed = (ms: number) =>
  ms < 60000
    ? (ms / 1000).toFixed(1) + 's'
    : Math.floor(ms / 60000) + 'm ' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + 's';

export class LiveProgress {
  private stage?: Phase;
  private history: Phase[] = [];
  private message = 'Starting';
  private since: number;
  constructor(private readonly started = Date.now()) {
    this.since = started;
  }
  update(text: string, now = Date.now()) {
    this.message = plain(text).trim() || 'Working';
    const current = phase(this.message);
    if (current && current !== this.stage) {
      if (this.stage) this.history.push(this.stage);
      if (this.history.length > 5) this.history.shift();
      this.stage = current;
      this.since = now;
    }
  }
  lines(w: number, now = Date.now(), tick = 0) {
    const spin = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[tick % 10]!;
    const total = elapsed(Math.max(0, now - this.started));
    const label = this.stage ?? 'Working';
    if (w < 50 || !this.stage)
      return ['  ' + coral(spin) + ' ' + clip(this.message, w - total.length - 7) + '  ' + muted(total)];
    const previous: string[] = [];
    const duration = elapsed(Math.max(0, now - this.since));
    const fullTimer = w >= 74 ? duration + ' here · ' + total + ' total' : total;
    for (const text of [...this.history].reverse()) {
      if (columns([text, ...previous, label].join('  ›  ')) + columns(fullTimer) + 8 > w) break;
      previous.unshift(text);
    }
    const trail = previous.length ? muted(previous.join('  ›  ') + '  ›  ') : '';
    const first = '  ' + coral(spin) + ' ' + trail + ivory(label);
    const timer = previous.length ? fullTimer : total;
    const headline = first + ' '.repeat(Math.max(2, w - columns(first) - timer.length - 2)) + muted(timer);
    const match = this.message.match(/(\d+) (?:\/|of) (\d+)/);
    let status = this.message
      .replace(/^run under the probe$/i, 'Sampling the workload')
      .replace(/^counting the calls of /i, 'Counting calls to ')
      .replace(/^measuring /i, 'Measuring ');
    status = status[0]!.toUpperCase() + status.slice(1);
    const meter =
      match && Number(match[2]) > 1 && w >= 60
        ? bar(Number(match[1]) / Number(match[2]), Math.min(18, Math.floor(w / 5)), mint) + '  '
        : '';
    return [headline, '    ' + meter + clip(status, w - columns(meter) - 6)];
  }
}

export function spinner() {
  if (!ansi || !process.stderr.isTTY) return { update: (_s: string) => {}, stop: () => {} };
  const display = new LiveProgress();
  let tick = 0,
    rows = 0,
    stopped = false;
  const erase = () => (rows ? '\r\x1b[2K' + '\x1b[1A\r\x1b[2K'.repeat(rows - 1) : '');
  const paint = () => {
    if (stopped) return;
    const lines = display.lines(width(), Date.now(), tick++);
    process.stderr.write(erase() + lines.join('\n'));
    rows = lines.length;
  };
  const timer = setInterval(paint, 110);
  return {
    update: (text: string) => {
      display.update(text);
      paint();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (rows) process.stderr.write(erase());
    },
  };
}
