import { isDeepStrictEqual } from 'node:util';
import type { Binding, Shape } from './types.js';

export type RecordRow = { args: unknown[]; value?: unknown; after?: unknown[]; ns?: number };
export type Answer = { value: unknown; after: unknown[] };
export type Suite = { inputs: unknown[][]; original: number; extra: number; payload: string };
const MiB = 1024 * 1024;
const invalid = () =>
  new Error('Unsupported or incomplete call data. Use JSON values with safe numbers and bounded arrays.');

function json(x: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (typeof x === 'number') return Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x));
  if (x == null || typeof x === 'boolean' || typeof x === 'string') return x !== undefined;
  if (typeof x !== 'object') return false;
  if (Array.isArray(x)) return x.length <= 300_000 && x.every((y) => json(y, depth + 1));
  return Object.values(x).every((y) => json(y, depth + 1));
}

function shape(x: unknown, type: Shape): boolean {
  switch (type) {
    case 'int':
      return Number.isSafeInteger(x);
    case 'uint':
      return Number.isSafeInteger(x) && Number(x) >= 0;
    case 'float':
      return typeof x === 'number' && Number.isFinite(x);
    case 'bool':
      return typeof x === 'boolean';
    case 'string':
      return typeof x === 'string';
    case 'json':
      return true;
    default:
      return x === null || (Array.isArray(x) && x.every((y) => shape(y, type.slice(0, -1) as Shape)));
  }
}

function lines(data: string, count: number, bytes: number) {
  if (Buffer.byteLength(data) > bytes) throw invalid();
  const arr = data.replace(/(?:\r?\n)$/, '').split(/\r?\n/);
  if (arr.length > count || arr.some((s) => !s)) throw invalid();
  return arr.map((line) => {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw invalid();
    }
    if (!row || Array.isArray(row) || typeof row !== 'object' || !json(row)) throw invalid();
    return row;
  });
}

// Preserve signed zero. Inserting a raw JSON number is supported on all
// runtimes in the CLI's engine range. Older runtimes must decline it.
export function encode(x: unknown): string {
  const raw = (JSON as typeof JSON & { rawJSON?: (s: string) => unknown }).rawJSON;
  return JSON.stringify(x, (_key, v) => {
    if (!Object.is(v, -0)) return v;
    if (!raw) throw invalid();
    return raw('-0');
  });
}

export function records(data: string, binding: Binding): RecordRow[] {
  const rows = lines(data, 16, 8 * MiB);
  for (const row of rows) {
    if (!Array.isArray(row.args) || row.args.length !== binding.parameters.length) throw invalid();
    for (const [i, t] of binding.parameters.entries()) {
      const arg = row.args[i],
        size = binding.parameterLengths?.[i];
      if (!shape(arg, t) || (size != null && (!Array.isArray(arg) || arg.length !== size))) throw invalid();
    }
    if (Object.hasOwn(row, 'after') && (!Array.isArray(row.after) || row.after.length !== row.args.length))
      throw invalid();
    if (Object.hasOwn(row, 'ns') && (typeof row.ns !== 'number' || row.ns < 0)) throw invalid();
    if (Buffer.byteLength(encode(row.args)) > 2 * MiB) throw invalid();
    if (Object.keys(row).some((k) => !['args', 'value', 'after', 'ns'].includes(k))) throw invalid();
  }
  return rows;
}

// Mutate one parameter at a time, never increasing a numeric bound or
// expanding an array. Values in a generated case always originate locally.
function variants(x: unknown, fixed: boolean): unknown[] {
  if (typeof x === 'boolean') return [!x];
  if (typeof x === 'number') return [0, Math.trunc(x / 2), Math.sign(x)];
  if (typeof x === 'string') {
    const sample = Array.from(x.slice(0, 128).replace(/[\uD800-\uDBFF]$/, ''));
    return [
      '',
      sample.slice(0, 1).join(''),
      sample.slice(0, Math.floor(sample.length / 2)).join(''),
      sample.reverse().join(''),
    ];
  }
  if (!Array.isArray(x) || !x.length) return [];
  const short = x.slice(0, 512);
  if (fixed) return x.length > 512 ? [] : [short.toReversed(), x.map(() => x[0])];
  return [
    [],
    short.slice(0, 1),
    short.slice(0, 2),
    short.toReversed(),
    short.slice(0, 8).map(() => x[0]),
    short.slice(-3),
  ];
}
export function suite(binding: Binding, rows: RecordRow[], generate = true): Suite {
  const inputs: unknown[][] = [],
    seen = new Set<string>(),
    text: string[] = [];
  let bytes = 0;
  const add = (a: unknown[]) => {
    const key = encode(a);
    if (seen.has(key)) return;
    const size = Buffer.byteLength(key) + 1;
    if (bytes + size > 8 * MiB) return;
    seen.add(key);
    bytes += size;
    inputs.push(a);
    text.push(key);
  };
  for (const { args } of rows) add(args);
  if (!inputs.length || rows.some((r) => !seen.has(encode(r.args)))) throw invalid();
  const original = inputs.length;
  if (generate) {
    outer: for (const { args } of rows) {
      for (const [i, arg] of args.entries()) {
        for (const v of variants(arg, binding.parameterLengths?.[i] != null)) {
          add(args.with(i, v));
          if (inputs.length - original === 8) break outer;
        }
      }
    }
  }
  // Reverse the repeated half to expose dependence on invocation order.
  const payload = [...text, ...text.toReversed()].join('\n') + '\n';
  return { inputs, original, extra: inputs.length - original, payload };
}

export function answers(data: string, cases: Suite, baseline: boolean): Answer[] {
  const rows = lines(data, 48, 32 * MiB);
  const n = cases.inputs.length;
  if (rows.length !== 2 * n) throw invalid();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (
      !Object.hasOwn(row, 'value') ||
      !Array.isArray(row.after) ||
      row.after.length !== cases.inputs[Math.min(i, rows.length - 1 - i)]!.length ||
      Object.keys(row).some((k) => k !== 'value' && k !== 'after')
    )
      throw invalid();
    if (i < n && !isDeepStrictEqual(row, rows[rows.length - 1 - i]))
      throw new Error(
        baseline
          ? 'Baseline call observations are not repeatable.'
          : 'Call replay mismatch on repeated input ' + (i + 1) + '.',
      );
  }
  return rows.slice(0, n);
}
export function verifyBaseline(rows: RecordRow[], cases: Suite, reference: Answer[]) {
  const byInput = new Map(cases.inputs.map((args, i) => [encode(args), reference[i]!]));
  for (const row of rows) {
    const value = byInput.get(encode(row.args));
    if (
      !value ||
      (Object.hasOwn(row, 'value') && !isDeepStrictEqual(row.value, value.value)) ||
      (row.after !== undefined && !isDeepStrictEqual(row.after, value.after))
    )
      throw new Error('Baseline replay disagrees with the recorded workload.');
  }
}
export function compare(
  reference: Answer[],
  candidate: Answer[],
  observation: 'return value' | 'stdout' = 'return value',
) {
  if (reference.length !== candidate.length) throw invalid();
  for (const [i, before] of reference.entries()) {
    if (!isDeepStrictEqual(before.value, candidate[i]!.value))
      throw new Error('Call replay mismatch on ' + observation + ' for input ' + (i + 1) + '.');
    if (!isDeepStrictEqual(before.after, candidate[i]!.after))
      throw new Error('Call replay mismatch on argument mutation for input ' + (i + 1) + '.');
  }
}
