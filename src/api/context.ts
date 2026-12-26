import type { Database } from '../db/driver.ts';
import { JsonReader } from '../http/body.ts';
import { readQuery } from '../http/query.ts';
import type { QuerySpec, QueryValues } from '../http/query.ts';
import type { Method, PathParams, Route } from '../http/router.ts';
import type { SearchIndex } from '../search/search-index.ts';
import type { Logger } from '../server/logger.ts';
import type { Metrics } from '../server/metrics.ts';
import { HttpError, NotFoundError, ValidationError } from '../util/errors.ts';
import { parseSentJson, stringifyJson } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { isNamespaceName } from '../util/names.ts';
import { isBlank, parseUuid } from '../util/uuid.ts';

export interface Settings {
  /** Require OpenLineage run IDs and event types on ingestion. */
  readonly strictRunEvents?: boolean | undefined;
  /** Namespaces that match this regular expression are left out of the list of namespaces. */
  readonly hiddenNamespaces?: string | undefined;
}

/** What a request handler works with. */
export interface Context {
  readonly request: Request;
  readonly url: URL;
  readonly db: Database;
  readonly metrics: Metrics;
  readonly logger: Logger;
  readonly search: SearchIndex | undefined;
  readonly settings: Settings;
}

/** A request whose path and query parameters are read. */
export interface Call<Path extends string, Spec extends QuerySpec> extends Context {
  readonly params: PathParams<Path>;
  readonly query: QueryValues<Spec>;
}

/** Declares a route. The answer of `handle` is sent as JSON unless it is a `Response`. */
export function route<const Path extends string, Spec extends QuerySpec>(
  method: Method,
  path: Path,
  query: Spec,
  handle: (call: Call<Path, Spec>) => Promise<unknown>,
): Route<Context> {
  return {
    method,
    path,
    handle: async (context, params) => {
      const values = readQuery(query, context.url.searchParams);
      const answer = await handle({ ...context, params: params as PathParams<Path>, query: values });
      return answer instanceof Response ? answer : json(answer);
    },
  };
}

const noRoute = (): NotFoundError => new NotFoundError('HTTP 404 Not Found');

/** Checks a path parameter by its name. */
export function readPathParam(name: string, value: string): string {
  if (name === 'namespace' ? !isNamespaceName(value) : isBlank(value)) throw noRoute();
  if (name !== 'version' && name !== 'id') return value;
  try {
    return parseUuid(value);
  } catch {
    throw noRoute();
  }
}

export function json(body: unknown, status = 200, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(stringifyJson(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;

/** The text of a request, which may be packed with gzip or deflate. */
export async function readText(request: Request): Promise<string> {
  const encoding = (request.headers.get('Content-Encoding') ?? 'identity').trim().toLowerCase();
  if (encoding === 'identity' || encoding === '' || request.body === null) return request.text();
  const format = encoding === 'x-gzip' ? 'gzip' : encoding;
  if (format !== 'gzip' && format !== 'deflate') throw new HttpError(415, `Content-Encoding '${encoding}' is not supported`);
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    for await (const bytes of request.body.pipeThrough(new DecompressionStream(format)) as unknown as AsyncIterable<Uint8Array>) {
      size += bytes.length;
      if (size > MAX_UNPACKED_BYTES) throw new HttpError(413, 'The request is too large');
      text += decoder.decode(bytes, { stream: true });
    }
  } catch (error) {
    throw error instanceof HttpError ? error : new HttpError(400, `The request is not packed with ${encoding}`);
  }
  return text + decoder.decode();
}

/** The JSON document of a request. */
export async function readJson(request: Request): Promise<Json> {
  const type = request.headers.get('Content-Type') ?? '';
  if (!/^application\/json\s*(;|$)/i.test(type)) throw new HttpError(415, 'HTTP 415 Unsupported Media Type');
  const text = await readText(request);
  if (isBlank(text)) throw new ValidationError(['The request body must not be null']);
  return parseSentJson(text);
}

export async function readBody<T>(request: Request, read: (body: JsonReader) => T): Promise<T> {
  return read(new JsonReader(await readJson(request)));
}

/** Throws an error with status 404 when a check fails. */
export async function ensure(check: Promise<boolean>, message: string): Promise<void> {
  if (!(await check)) throw new NotFoundError(message);
}

export function found<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new NotFoundError(message);
  return value;
}
