export function formatTotals(cents: readonly number[]) {
  const values: string[] = [];
  for (const value of cents) {
    values.push(new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'}).format(value / 100));
  }
  return values;
}
