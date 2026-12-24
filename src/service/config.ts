import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { safe } from '../workspace.js';

export const defaultScenario = 'fast-service.json';
export const host = '127.0.0.1';

const integer = (min: number, max: number, value: number) => z.int().min(min).max(max).default(value);
const path = z
  .string()
  .max(4096)
  .regex(/^\/(?!\/)[\x21-\x7e]*$/)
  .refine((p) => !/[\\#]/.test(p));
const header = z.string().regex(/^[a-zA-Z0-9-]{1,80}$/);
const headers = z
  .record(
    header,
    z
      .string()
      .max(4096)
      .regex(/^[\x20-\x7e]*$/),
  )
  .refine((values) => {
    const names = Object.keys(values).map((key) => key.toLowerCase());
    return names.length <= 32 && new Set(names).size === names.length;
  });
const body = { text: z.string().optional(), json: z.unknown().optional() };
const expect = z
  .strictObject({
    status: integer(200, 599, 200),
    headers: headers.optional(),
    ...body,
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .prefault({});

const route = z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']).default('GET'),
  path,
  headers: headers.optional(),
  ...body,
  expect,
});

const config = z.strictObject({
  start: z
    .array(
      z
        .string()
        .max(8192)
        .refine((s) => !s.includes('\0')),
    )
    .min(1)
    .max(128),
  ready: path.default('/health'),
  readyTimeoutMs: integer(100, 60_000, 10_000),
  requestTimeoutMs: integer(10, 60_000, 5000),
  timeoutMs: integer(100, 120_000, 60_000),
  maxResponseBytes: integer(1, 8_388_608, 2_097_152),
  warmup: integer(0, 100, 2),
  iterations: integer(1, 1000, 10),
  concurrency: integer(1, 16, 1),
  requests: z.array(route).min(1).max(32),
});

export type Scenario = z.infer<typeof config>;
export type Route = Scenario['requests'][number];

function readScenario(root: string, file: string) {
  let name;
  try {
    name = safe(root, file.replaceAll('\\', '/').replace(/^(\.\/)+/, ''));
  } catch {
    throw new Error('Use a project-relative scenario path without symlinks or traversal.');
  }
  let raw;
  try {
    const stat = statSync(name);
    if (!stat.isFile() || stat.size > 512 * 1024) throw new Error();
    raw = readFileSync(name);
  } catch {
    throw new Error('Use a readable service scenario file of at most 512 KiB (default fast-service.json).');
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    // Reject excessive nesting here, before a request body or a digest needs to be encoded.
    JSON.stringify(parsed);
    return parsed;
  } catch {
    throw new Error('Use valid UTF-8 JSON with limited nesting for the service scenario.');
  }
}

export function loadScenario(root: string, file = defaultScenario): Scenario {
  const result = config.safeParse(readScenario(root, file));
  if (!result.success) {
    // Parser messages can include values and header names. Only disclose schema locations.
    const problem = result.error.issues[0]!;
    const parts = problem.path;
    const at = parts.includes('headers') ? parts.slice(0, parts.indexOf('headers') + 1) : parts;
    const hint = ['path', 'ready'].includes(String(at.at(-1)))
      ? 'Use a local path starting with one slash, without spaces, backslashes or fragments.'
      : problem.code === 'unrecognized_keys'
        ? 'Unknown field.'
        : 'Check its type and allowed range.';
    throw new Error('Invalid service scenario at ' + (at.join('.') || 'root') + '. ' + hint);
  }
  const scenario = result.data;
  if (!scenario.start[0]!.trim()) throw new Error('Service start needs an executable.');
  if ((scenario.iterations + scenario.warmup) * scenario.requests.length > 10_000)
    throw new Error('Service scenario exceeds 10,000 requests including warmup.');
  if (scenario.concurrency > scenario.iterations)
    throw new Error('Set concurrency at or below iterations.');

  const labels = new Set<string>();
  for (const [i, request] of scenario.requests.entries()) {
    const key = 'requests.' + i;
    if (labels.has(request.name)) throw new Error('Use unique service request names.');
    labels.add(request.name);
    const forbidden =
      /^(host|connection|content-length|transfer-encoding|upgrade|expect|te|trailer|proxy-.*)$/i;
    if (Object.keys(request.headers ?? {}).some((name) => forbidden.test(name)))
      throw new Error(key + ' cannot override the host, proxy or connection framing headers.');
    const payload = (v: Route | Route['expect']) =>
      Number(v.text !== undefined) + Number(v.json !== undefined);
    if (payload(request) > 1 || payload(request.expect) > 1)
      throw new Error(key + ' can specify either text or json for each body.');
    if (payload(request) && ['GET', 'HEAD'].includes(request.method))
      throw new Error(key + ' cannot send a body with GET or HEAD.');
  }
  return scenario;
}
