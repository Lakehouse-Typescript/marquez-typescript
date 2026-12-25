import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { ServerOptions as TlsOptions } from 'node:https';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

export { webUi } from './web-ui.ts';
export type { WebUi, WebUiOptions } from './web-ui.ts';

export type RequestHandler = (request: Request) => Promise<Response>;

export interface ServeOptions {
  /** `0` picks a free port. The default is 5000. */
  readonly port?: number | undefined;
  /** The address to listen on. The default is every address of this machine. */
  readonly host?: string | undefined;
  /** The largest request body in bytes. The default is 100 MiB. */
  readonly maxBodyBytes?: number | undefined;
  /** Serve HTTPS with this certificate, for example `{ cert, key }` or `{ pfx, passphrase }`. */
  readonly tls?: TlsOptions | undefined;
}

/** A server that accepts requests until it is closed. */
export interface RunningServer extends AsyncDisposable {
  readonly port: number;
  readonly url: string;
  /** Stops to accept requests, answers the ones that are under way and closes. */
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 100 * 1024 * 1024;
/** Shorter answers are sent as they are. */
const MIN_GZIP_BYTES = 1024;
const compress = promisify(gzip);

const readBytes = (incoming: IncomingMessage, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    incoming.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    incoming.on('end', () => resolve(size > limit ? undefined : new Uint8Array(Buffer.concat(chunks))));
    incoming.on('error', reject);
  });

async function toRequest(incoming: IncomingMessage, limit: number, scheme: string): Promise<Request | number> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const one of Array.isArray(value) ? value : [value ?? '']) headers.append(name, one);
  }
  const method = incoming.method ?? 'GET';
  if (method === 'TRACE' || method === 'CONNECT' || method === 'TRACK') return 405;
  let url: URL;
  try {
    // A path that starts with two slashes is a path, not the name of a host.
    url = new URL(`${scheme}://${incoming.headers.host || 'localhost'}${incoming.url?.startsWith('/') ? incoming.url : '/'}`);
  } catch {
    return 400;
  }
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const body = hasBody ? await readBytes(incoming, limit) : null;
  if (body === undefined) return 413;
  return new Request(url, { method, headers, body });
}

async function send(response: Response, incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => (headers[name] = value));
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  if (response.body === null) {
    const known = incoming.method !== 'HEAD' && response.status !== 304 && response.status !== 204;
    outgoing.writeHead(response.status, known ? { 'content-length': 0, ...headers } : headers).end();
    return;
  }
  let body = Buffer.from(await response.arrayBuffer());
  if (body.length >= MIN_GZIP_BYTES && headers['content-encoding'] === undefined) {
    headers['vary'] = 'Accept-Encoding';
    if (/\bgzip\b(?!\s*;\s*q=0(?:\.0+)?(?:,|\s|$))/i.test(String(incoming.headers['accept-encoding'] ?? ''))) {
      body = await compress(body, { level: 4 });
      headers['content-encoding'] = 'gzip';
    }
  }
  outgoing.writeHead(response.status, { ...headers, 'content-length': body.length }).end(body);
}

/**
 * Serves requests over HTTP with Node.js.
 *
 * ```ts
 * const server = await serve(marquez.fetch, { port: 5000 });
 * ```
 */
export async function serve(handler: RequestHandler, options: ServeOptions = {}): Promise<RunningServer> {
  const { port = 5000, host, maxBodyBytes = MAX_BODY_BYTES, tls } = options;
  const scheme = tls ? 'https' : 'http';
  let closing = false;
  const listener: RequestListener = (incoming, outgoing) => {
    if (closing) outgoing.shouldKeepAlive = false;
    toRequest(incoming, maxBodyBytes, scheme)
      .then((request) => (typeof request === 'number' ? new Response(null, { status: request }) : handler(request)))
      .then((response) => send(response, incoming, outgoing))
      .catch(() => {
        if (!outgoing.headersSent) outgoing.writeHead(500);
        outgoing.end();
      })
      .finally(() => {
        if (closing) server.closeIdleConnections();
      });
  };
  const server = tls ? createTlsServer(tls, listener) : createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise((resolve, reject) => {
      closing = true;
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
    });
  return {
    port: address.port,
    url: `${scheme}://${host && host !== '0.0.0.0' && host !== '::' ? (host.includes(':') ? `[${host}]` : host) : 'localhost'}:${address.port}`,
    close,
    [Symbol.asyncDispose]: close,
  };
}
