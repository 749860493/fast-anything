// A 15-second reading contributes watts / 240,000 kilowatt-hours.
export function forecastCents(dailyWatts, hourlyRates) {
  let charges = 0;
  for (let sample = 0; sample < hourlyRates.length * 240; sample++) {
    charges += (dailyWatts[sample % dailyWatts.length] * hourlyRates[Math.floor(sample / 240)]) / 240_000;
  }
  return charges;
}
