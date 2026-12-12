import _ from './lodash.js';
const events = Array.from({ length: 4400 }, (_, i) => ({
  id: i % 1909,
  region: i % 23,
  sales: (i * 17) % 502,
}));
let sum = 0;
for (let i = 0; i < 105; i++) {
  const sorted = _.orderBy(events, ['region', 'sales'], ['asc', 'desc']);
  const top = _.uniqBy(sorted, 'id');
  const regions = _.groupBy(top, 'region');
  sum = (Math.imul(sum, 7) + _.sumBy(regions[i % 23], 'sales')) >>> 0;
}
console.log(sum);
