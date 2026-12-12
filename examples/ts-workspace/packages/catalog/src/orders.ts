import { canonicalSku } from '@format/sku';

export type Line = {
  sku: string;
  amount: number;
  warehouse: string;
};

/** Keep the earliest quote for each product, in arrival order. */
export function firstQuotes(lines: readonly Line[]): Line[] {
  const output: Line[] = [];
  const observed: Array<string> = [];
  for (const line of lines) {
    const key = canonicalSku(line.sku);
    if (!observed.includes(key)) {
      observed.push(key);
      output.push(line);
    }
  }
  return output;
}
