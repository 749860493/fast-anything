import { firstQuotes, type Line } from '@store/catalog';

function catalog(size: number): Line[] {
  return Array.from({ length: size }, (_, i) => ({
    sku: (i % 3 === 0 ? ' prod-' : 'PROD-') + ((i * 911) % 3109),
    amount: 10 + (i * 29) % 113,
    warehouse: 'IT-' + (i % 5),
  }));
}

const input = catalog(6000);
let checksum = 0;
for (let run = 0; run < 18; run++) {
  for (const row of firstQuotes(input)) {
    checksum = (Math.imul(checksum, 31) + row.amount) >>> 0;
  }
}
console.log(JSON.stringify({ checksum }));
