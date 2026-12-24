// Checkpoint 0 follows warmup. Each later reading follows an identical batch.
// Managed probes collect first. OS probes read a current process counter.

export type Site = { file: string; line: number; bytes: number; name?: string };
export type Checkpoint = { seq: number; bytes: number; rss: number | null; sites: Site[] };

type Analysis = {
  status: 'growth' | 'stable' | 'inconclusive';
  growthBytes: number;
  bytesPerCall: number;
  reason: string;
  sites: Site[];
  trendBytes: number;
  noiseBytes: number;
};

export const BATCHES = 10;
// OS counters include allocator drift and other process-wide changes.
export const thresholdBytes = (resident: boolean) => (resident ? 1024 : 128) * 1024;
// The fitted rise must dwarf the typical distance of a reading from the line.
const NOISE_MARGIN = 8;

const natural = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// Theil-Sen takes the median slope of every pair, so one wild reading has little pull.
function slopeOf(values: number[]): number {
  const slopes: number[] = [];
  for (let i = 0; i < values.length; i++) {
    for (let j = i + 1; j < values.length; j++) slopes.push((values[j]! - values[i]!) / (j - i));
  }
  return median(slopes);
}

function problem(samples: Checkpoint[], callsPerBatch: number): string | null {
  if (!natural(callsPerBatch) || callsPerBatch === 0) {
    return 'The number of calls per batch must be a positive whole number.';
  }
  if (!Array.isArray(samples) || samples.length !== BATCHES + 1) {
    return 'The run must provide exactly 11 checkpoints.';
  }
  // An indexed loop also visits holes, which every() would skip.
  for (let i = 0; i <= BATCHES; i++) {
    const sample = samples[i];
    if (sample?.seq !== i || !natural(sample.bytes) || (sample.rss !== null && !natural(sample.rss))) {
      return 'A checkpoint is missing, out of order or has an invalid memory reading.';
    }
  }
  return null;
}

export function analyze(samples: Checkpoint[], callsPerBatch: number, resident = false): Analysis {
  const error = problem(samples, callsPerBatch);
  if (error) {
    return {
      status: 'inconclusive',
      growthBytes: 0,
      bytesPerCall: 0,
      reason: error,
      sites: [],
      trendBytes: 0,
      noiseBytes: 0,
    };
  }

  // Work from the first reading so the baseline size cannot change the verdict.
  const rise = samples.map((sample) => sample.bytes - samples[0]!.bytes);
  const deltas = rise.slice(1).map((value, i) => value - rise[i]!);
  const tail = deltas.slice(-3);
  const growth = rise[BATCHES]!;
  const slope = slopeOf(rise);
  const trend = slope * BATCHES;
  const offsets = rise.map((value, i) => value - slope * i);
  const center = median(offsets);
  const noise = median(offsets.map((offset) => Math.abs(offset - center)));

  // The halves share checkpoint 5. Both must agree with the whole run, and the
  // later one must not be slowing down as a filling cache does.
  const early = slopeOf(rise.slice(0, 6));
  const late = slopeOf(rise.slice(5));
  const rising = (delta: number) => delta >= slope / 4;
  const floor = thresholdBytes(resident);
  const minStep = floor / BATCHES;
  const sustained =
    trend >= floor &&
    growth >= Math.max(floor, trend / 2) &&
    trend >= NOISE_MARGIN * noise &&
    deltas.filter(rising).length >= 8 &&
    tail.every(rising) &&
    [early, late].every((half) => half >= slope / 2 && half <= slope * 2) &&
    late >= (early * 2) / 3;

  let status: Analysis['status'] = 'stable';
  let reason: string;
  if (sustained) {
    status = 'growth';
    reason = resident
      ? 'Process memory kept rising, including in the last three batches.'
      : 'Retained memory kept rising after forced garbage collection, including in the last three batches.';
  } else if (trend < floor) {
    reason =
      'No sustained growth was observed in this run. Any overall trend stayed below the detection floor.';
  } else if (tail.every((delta) => Math.abs(delta) < minStep)) {
    reason = 'No sustained growth was observed in this run. Memory stayed level in the last three batches.';
  } else if (deltas.filter((delta) => delta >= minStep).length <= 2) {
    reason = 'No sustained growth was observed in this run. Memory only rose in isolated steps.';
  } else {
    status = 'inconclusive';
    reason = 'Memory moved too unevenly to tell whether the growth is sustained.';
  }

  // Attribution is only offered next to a growth verdict.
  const final = samples[BATCHES]!.sites;
  const sites =
    !resident && status === 'growth' && Array.isArray(final)
      ? final
          .filter((site) => natural(site?.bytes) && site.bytes > 0)
          .sort((a, b) => b.bytes - a.bytes)
          .slice(0, 8)
      : [];

  return {
    status,
    growthBytes: growth,
    bytesPerCall: slope / callsPerBatch,
    reason,
    sites,
    trendBytes: Math.round(slope) || 0,
    noiseBytes: Math.round(noise),
  };
}
