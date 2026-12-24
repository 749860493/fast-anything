import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Options } from '../model.js';
import { confirm, isCancel, text, type MenuItem } from '../menu.js';
import { muted, wrap } from '../terminal.js';
import { projectPath } from './inventory.js';

type Pick = (message: string, items: MenuItem[]) => Promise<string | undefined>;

export function countWarning(raw: string, max: number, min = 1) {
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max)
    return 'Use digits without separators, from ' + min + ' to ' + max + '.';
}
export function rateWarning(raw: string) {
  if (!/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(raw) || Number(raw.replace(',', '.')) > 1e6)
    return 'Enter a rate from 0 to 1000000, such as 0.05 or 0,05.';
}

const unquote = (v: string) => v.replace(/^"([^"]+)"$/, '$1');
async function artifact(root: string, current?: string) {
  const path = await text({
    message: current
      ? 'Previous file or folder to compare against'
      : 'Build file or folder in this project',
    defaultValue: current ? undefined : ['dist', 'build', 'out'].find((p) => existsSync(join(root, p))),
    validate(raw) {
      try {
        const name = projectPath(root, unquote(raw));
        if (name === current) return 'Choose a different file or folder for the previous build.';
        if (existsSync(join(root, name))) return;
      } catch {
        // Keep the user at this field on a typo or paste outside the project.
      }
      return 'Choose an existing file or folder inside this project, e.g. dist.';
    },
  });
  return isCancel(path) ? undefined : projectPath(root, unquote(path));
}

async function rates(pick: Pick): Promise<Options | undefined> {
  const kind = await pick('Which costs should we estimate?', [
    { value: 'transfer', label: 'Downloads', hint: 'Cost for all full downloads' },
    { value: 'both', label: 'Downloads and storage', hint: 'Include extra copies' },
    { value: 'storage', label: 'Storage only', hint: 'Price per GB per month' },
  ]);
  if (!kind) return;
  const o: Options = {};
  if (kind !== 'storage') {
    const n = await text({
      message: 'Number of full downloads over the entire period',
      placeholder: '50000',
      validate: (v) => countWarning(v, 1e12),
    });
    if (isCancel(n)) return;
    const rate = await text({ message: 'Your transfer price per GB', validate: rateWarning });
    if (isCancel(rate)) return;
    o.downloads = Number(n);
    o.pricePerGb = Number(rate.replace(',', '.'));
  }
  if (kind !== 'transfer') {
    const months = await text({
      message: 'Months of storage',
      defaultValue: '1',
      validate: (v) => countWarning(v, 1200),
    });
    if (isCancel(months)) return;
    const rate = await text({ message: 'Your storage price per GB per month', validate: rateWarning });
    if (isCancel(rate)) return;
    o.months = Number(months);
    o.storagePerGb = Number(rate.replace(',', '.'));
  }
  const currency = await text({
    message: 'Currency code, e.g. EUR or USD',
    validate: (v) => (/^[a-z]{3}$/i.test(v) ? undefined : 'Use a three-letter currency code, e.g. EUR.'),
  });
  if (isCancel(currency)) return;
  return { ...o, currency: currency.toUpperCase() };
}

export async function buildTask(
  root: string,
  pick: Pick,
): Promise<{ command: 'size' | 'optimize'; options: Options } | undefined> {
  const path = await artifact(root);
  if (!path) return;
  const mode = await pick('What should we measure?', [
    { value: 'audit', label: 'Size and duplicates', hint: 'Read only' },
    { value: 'compare', label: 'Compare two builds', hint: 'What grew or shrank' },
    { value: 'cost', label: 'Estimate costs', hint: 'Your rates · any file or folder' },
    { value: 'pack', label: 'Try lossless compression', hint: 'Private PNG, ZIP and gzip copies' },
    { value: 'web', label: 'Check web downloads', hint: 'Keep originals with Brotli or gzip' },
    { value: 'budget', label: 'Check a size limit', hint: 'Exact byte count' },
  ]);
  if (!mode) return;
  const options: Options = { artifact: path };
  let priced = mode === 'cost';
  if (mode === 'compare') {
    const old = await artifact(root, path);
    if (!old) return;
    options.compare = old;
    const compareCost = await confirm({
      message: 'Compare download or storage cost too?',
      initialValue: false,
    });
    if (isCancel(compareCost)) return;
    priced = compareCost;
  }
  if (mode === 'budget') {
    const limit = await text({
      message: 'Maximum build size in bytes · 1 GB = 1000000000',
      validate: (v) => countWarning(v, Number.MAX_SAFE_INTEGER, 0),
    });
    if (isCancel(limit)) return;
    options.maxBytes = Number(limit);
  }
  if (priced) {
    const entered = await rates(pick);
    if (!entered) return;
    Object.assign(options, entered);
  }
  const canOptimize = options.pricePerGb || options.storagePerGb;
  const codecs = [
    { value: 'brotli', label: 'Brotli', hint: 'Compare with uncompressed files' },
    { value: 'gzip', label: 'gzip', hint: 'Compare with uncompressed files' },
    { value: 'gzip-to-br', label: 'Brotli vs gzip', hint: 'Already using on-demand gzip' },
  ];
  let strategy: string | undefined = mode;
  if (mode === 'web') strategy = await pick('Which web format does your server support?', codecs);
  if (mode === 'cost' && canOptimize)
    strategy = await pick('Estimate costs for', [
      { value: 'audit', label: 'Current build', hint: 'Read only' },
      { value: 'pack', label: 'Lossless copies', hint: 'Keep only lower-cost PNG, ZIP or gzip files' },
      ...(options.pricePerGb ? codecs : []),
    ]);
  if (!strategy) return;
  if (strategy === 'brotli' || strategy === 'gzip') options.delivery = strategy;
  if (strategy === 'gzip-to-br') {
    options.delivery = 'brotli';
    options.baselineDelivery = 'gzip';
  }
  if (strategy === 'pack' || options.delivery) {
    for (const line of wrap('Only verified copies are saved. Your project stays unchanged.'))
      console.log('  ' + muted(line));
    options.goal = priced ? 'cost' : 'size';
    return { command: 'optimize', options };
  }
  return { command: 'size', options };
}
