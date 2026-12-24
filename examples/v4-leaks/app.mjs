// The dashboard needs only a summary. Keeping all the parsed readings
// after each request makes the same tiny answer cost more memory over time.
const history = [];

export function processRequest(sensor) {
  const readings = new Array(16_384).fill(sensor);
  history.push(readings);
  return { sensor, average: readings.reduce((a, b) => a + b, 0) / readings.length };
}

export function summarize(sensor) {
  const readings = new Array(16_384).fill(sensor);
  return { sensor, average: readings.reduce((a, b) => a + b, 0) / readings.length };
}
