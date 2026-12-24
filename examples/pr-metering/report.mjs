import { forecastCents } from './energy.mjs';

// Repeat each meter's daily profile against one billing period of hourly electricity prices.
const period = process.argv[2];
if (!['quarter', 'month'].includes(period)) throw new Error('Choose month or quarter.');
const days = period === 'quarter' ? 90 : 30;
const hourlyRates = Array.from({ length: days * 24 }, (_, hour) => 12 + ((hour * 7) % 17));
const centsByMeter = [];
for (let meter = 0; meter < (period === 'quarter' ? 48 : 128); meter++) {
  const dailyWatts = Array.from({ length: 24 * 240 }, (_, i) => 200 + ((i * 37 + meter * 251) % 2800));
  centsByMeter.push(Math.round(forecastCents(dailyWatts, hourlyRates)));
}
console.log(JSON.stringify({ days, centsByMeter }));
