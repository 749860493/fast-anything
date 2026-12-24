import type { Options } from '../model.js';

export function checkRates(o: Options) {
  if ((o.downloads === undefined) !== (o.pricePerGb === undefined))
    throw new Error('For transfer estimates set --downloads and --price-per-gb together.');
  if (o.months !== undefined && o.storagePerGb === undefined)
    throw new Error('Use --months with --storage-per-gb.');
  if (
    (o.goal === 'cost' || o.currency !== undefined) &&
    o.pricePerGb === undefined &&
    o.storagePerGb === undefined
  )
    throw new Error(
      'Enter your own transfer or storage rate. Try --downloads 1000 --price-per-gb 0.05 or --storage-per-gb 0.02.',
    );
  if (o.goal === 'cost' && !(o.pricePerGb || o.storagePerGb))
    throw new Error('To optimize cost, enter at least one nonzero rate.');
}

// Keep exact ties from rounding into a fictitious net saving. A JS number's
// canonical decimal representation is the rate shared by CLI and MCP.
function rate(value = 0) {
  const [whole, exponent] = String(value).split('e');
  const [integer, fraction = ''] = whole!.split('.');
  return { mantissa: BigInt(integer! + fraction), power: Number(exponent ?? 0) - fraction.length };
}

// Decimal GB for pricing. Downloads are the total over the selected period.
// Keeping a compressed sibling increases stored bytes even as delivery shrinks.
export function estimate(
  o: Options,
  original: number,
  delivered: number,
  stored: number,
  storedBefore = original,
) {
  if (o.pricePerGb === undefined && o.storagePerGb === undefined) return;
  const bill = (bytes: number, storage: number) => {
    const transferGb = (bytes / 1e9) * (o.downloads ?? 0);
    const gbMonths = (storage / 1e9) * (o.months ?? 1);
    const transfer = transferGb * (o.pricePerGb ?? 0),
      holding = gbMonths * (o.storagePerGb ?? 0);
    return { transferGb, gbMonths, transfer, storage: holding, total: transfer + holding };
  };
  const before = bill(original, storedBefore),
    after = bill(delivered, stored);
  // Solve in bytes rather than subtracting two potentially large bills.
  const transfer = rate(o.pricePerGb),
    holding = rate(o.storagePerGb);
  const power = Math.min(transfer.power, holding.power);
  const perDownload =
    BigInt(original - delivered) * transfer.mantissa * 10n ** BigInt(transfer.power - power);
  const extraStorage =
    BigInt(stored - storedBefore) *
    BigInt(o.months ?? 1) *
    holding.mantissa *
    10n ** BigInt(holding.power - power);
  const firstSaving =
    perDownload > 0n && extraStorage > 0n ? Number(extraStorage / perDownload + 1n) : undefined;
  const saving = Number(String(perDownload * BigInt(o.downloads ?? 0) - extraStorage) + 'e' + (power - 9));
  return {
    downloads: o.downloads,
    pricePerGb: o.pricePerGb,
    storagePerGb: o.storagePerGb,
    months: o.storagePerGb !== undefined ? (o.months ?? 1) : undefined,
    currency: o.currency,
    before,
    after,
    saving,
    firstSavingDownload:
      firstSaving !== undefined && Number.isSafeInteger(firstSaving) ? firstSaving : undefined,
    assumptions:
      'Decimal GB. Full downloads with no cache hits. Only supplied linear rates count. Excludes compute, taxes, free tiers and other charges.',
  };
}
export function money(value: number, currency?: string) {
  const n = Math.abs(value);
  return (
    (value < 0 ? '-' : '') +
    (currency ? currency + ' ' : '') +
    (n > 0 && n < 0.0001
      ? n.toExponential(2)
      : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n >= 1 ? 2 : 6 })) +
    (currency ? '' : ' units')
  );
}
