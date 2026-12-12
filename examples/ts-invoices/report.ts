import {allowedAccounts} from './filter.ts';
import {formatTotals} from './format.ts';

const ids = Array.from({length: 5500}, (_, i) => (i * 193) % 8500);
const totals = Array.from({length: 1500}, (_, i) => (i * 137 + 17) % 990001);
let checksum = 0;
for (let region = 0; region < 12; region++) {
  const mask = Array.from({length: 2900}, (_, i) => (i * 47 + region % 4) % 8500);
  const visible = allowedAccounts(ids, mask);
  const formatted = formatTotals(totals.slice(region % 4));
  for (const id of visible) checksum = (Math.imul(checksum, 33) + id) >>> 0;
  for (const label of formatted) {
    for (const c of label) checksum = (Math.imul(checksum, 33) + c.charCodeAt(0)) >>> 0;
  }
}
console.log(checksum);
