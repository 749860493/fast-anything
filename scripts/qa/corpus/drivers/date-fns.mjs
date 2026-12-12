import { format } from './src/format/index.ts';
import { addDays } from './src/addDays/index.ts';
const start = new Date(Date.UTC(2024, 0, 1, 13, 35, 0));
let sum = 0;
for (let i = 0; i < 32000; i++) {
  const label = format(addDays(start, i % 1461), 'EEEE, MMMM do yyyy HH:mm:ss XXX');
  sum = (Math.imul(sum, 31) + label.charCodeAt(0) + label.length) >>> 0;
}
console.log(sum);
