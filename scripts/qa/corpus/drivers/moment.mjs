import moment from './moment.js';
let count = 0;
for (let i = 0; i < 16000; i++) {
  const event = moment.utc('2024-02-29 12:34:56', 'YYYY-MM-DD HH:mm:ss', true).add(i, 'days');
  const label = event.format('dddd, MMMM Do YYYY, HH:mm:ss');
  count = (Math.imul(count, 31) + label.length + label.charCodeAt(0)) >>> 0;
}
console.log(count);
