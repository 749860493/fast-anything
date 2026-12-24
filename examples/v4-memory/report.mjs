import { forecastCents } from './energy.mjs';

// Repeat each meter's daily profile against 90 days of hourly electricity prices.
const hourlyRates = Array.from({ length: 90 * 24 }, (_, hour) => 12 + ((hour * 7) % 17));
const centsByMeter = [];
for (let meter = 0; meter < 48; meter++) {
  const dailyWatts = Array.from({ length: 24 * 240 }, (_, i) => 200 + ((i * 37 + meter * 251) % 2800));
  centsByMeter.push(Math.round(forecastCents(dailyWatts, hourlyRates)));
}
console.log(JSON.stringify({ centsByMeter }));
