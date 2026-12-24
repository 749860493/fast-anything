import { createHash } from 'node:crypto';
import { Agent, request, type IncomingHttpHeaders } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { host, type Scenario, type Route } from './config.js';

type Response = {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  latency: number;
};

// Exclude volatile transport metadata (Date, Keep-Alive, request IDs).
// Semantic header values are hashed with the body and never enter a report.
const semantics =
  /^(?:cache-control|vary|content-disposition|content-language|content-range|etag|set-cookie|allow|www-authenticate|x-content-type-options|x-frame-options|referrer-policy|content-security-policy(?:-report-only)?|access-control-.+|cross-origin-.+|strict-transport-security)$/;

function prepare(route: Route) {
  const headers = Object.fromEntries(
    Object.entries(route.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  if (route.json !== undefined) headers['content-type'] ??= 'application/json';
  const content = route.json === undefined ? route.text : JSON.stringify(route.json);
  const body = content === undefined ? undefined : Buffer.from(content);
  if (body) headers['content-length'] = String(body.length);
  return { headers, body, method: route.method, path: route.path };
}

type Payload = Pick<ReturnType<typeof prepare>, 'method' | 'path'> & Partial<ReturnType<typeof prepare>>;

class TransportError extends Error {}

// A numeric host and an explicit Agent avoid URL resolution, redirects and ambient proxies.
export class Client {
  readonly agent: Agent;
  readonly payloads: Payload[];
  readonly config: Scenario;
  readonly port: number;

  constructor(port: number, config: Scenario) {
    this.agent = new Agent({ keepAlive: true, maxSockets: config.concurrency });
    this.payloads = config.requests.map(prepare);
    this.config = config;
    this.port = port;
  }

  private send(payload: Payload, signal: AbortSignal): Promise<Response> {
    signal.throwIfAborted();
    const started = performance.now();
    const { requestTimeoutMs, maxResponseBytes } = this.config;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), requestTimeoutMs);
    const stop = AbortSignal.any([signal, timeout.signal]);
    return new Promise<Response>((resolve, reject) => {
      const req = request({
        host,
        port: this.port,
        path: payload.path,
        method: payload.method,
        headers: payload.headers,
        agent: this.agent,
        signal: stop,
      });
      const failed = () =>
        reject(
          new TransportError(
            timeout.signal.aborted
              ? 'request timed out after ' + requestTimeoutMs + ' ms'
              : 'HTTP exchange failed',
          ),
        );
      req.on('error', failed);
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        reject(new Error('HTTP protocol upgrades are unsupported'));
      });
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('error', failed);
        res.on('data', (data: Buffer) => {
          size += data.length;
          if (size > maxResponseBytes) {
            reject(new Error('response exceeds ' + maxResponseBytes + ' bytes'));
            res.destroy();
          } else chunks.push(data);
        });
        res.on('end', () => {
          if (!res.complete) return failed();
          const latency = performance.now() - started;
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body: Buffer.concat(chunks, size),
            latency,
          });
        });
      });
      req.end(payload.body);
    }).finally(() => clearTimeout(timer));
  }

  async ready(signal: AbortSignal) {
    const { ready, readyTimeoutMs } = this.config;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), readyTimeoutMs);
    const stop = AbortSignal.any([signal, timeout.signal]);
    let last = '';
    try {
      while (!stop.aborted) {
        try {
          const { status } = await this.send({ method: 'GET', path: ready }, stop);
          if (status >= 200 && status < 300) return;
          last = ' (last HTTP status ' + status + ')';
        } catch (error) {
          if (!(error instanceof TransportError)) throw error;
          last = ' (' + error.message + ')';
        }
        await delay(50, undefined, { signal: stop });
      }
    } finally {
      clearTimeout(timer);
      signal.throwIfAborted();
      if (timeout.signal.aborted)
        throw new Error(
          'Service readiness timed out after ' +
            readyTimeoutMs +
            ' ms' +
            last +
            '. Check HOST, PORT and ready.',
        );
    }
  }

  async measure(i: number, signal: AbortSignal) {
    const route = this.config.requests[i]!;
    const response = await this.send(this.payloads[i]!, signal);
    const { status, headers, body, latency } = response;
    const { expect } = route;
    if (expect.status !== status)
      throw new Error('expected HTTP ' + expect.status + ', received ' + status);
    for (const [key, value] of Object.entries(expect.headers ?? {}))
      if (headers[key.toLowerCase()] !== value) throw new Error('response header mismatch');
    if (expect.text !== undefined && !body.equals(Buffer.from(expect.text)))
      throw new Error('text body mismatch');
    if (expect.json !== undefined) {
      let matches = false;
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
        matches = isDeepStrictEqual(parsed, expect.json);
      } catch {
        throw new Error('invalid JSON response');
      }
      if (!matches) throw new Error('JSON body mismatch');
    }
    const hash = createHash('sha256').update(body).digest('hex');
    if (expect.sha256 !== undefined && hash !== expect.sha256) throw new Error('response SHA-256 mismatch');
    const observed = [status, hash, headers['content-type'], headers['content-encoding'], headers.location];
    for (const key of Object.keys(headers)
      .filter((k) => semantics.test(k))
      .sort()) {
      observed.push(key, JSON.stringify(headers[key]));
    }
    const signature = createHash('sha256').update(JSON.stringify(observed)).digest('hex');
    return { latency, signature };
  }
}
