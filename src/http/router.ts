import { HttpError, NotFoundError } from '../util/errors.ts';

export type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';

/** The names in braces of a path such as `/namespaces/{namespace}/jobs/{job}`. */
export type PathParams<Path extends string> = {
  readonly [Name in Path extends `${string}{${infer _}}${string}` ? NamesIn<Path> : never]: string;
};
type NamesIn<Path extends string> = Path extends `${string}{${infer Name}}${infer Rest}` ? Name | NamesIn<Rest> : never;

export interface Route<Context> {
  readonly method: Method;
  readonly path: string;
  readonly handle: (context: Context, params: Readonly<Record<string, string>>) => Promise<Response> | Response;
}

export interface Match<Context> {
  readonly route: Route<Context>;
  readonly params: Readonly<Record<string, string>>;
}

interface Endpoint<Context> {
  readonly segments: readonly { readonly name: string; readonly isParam: boolean }[];
  readonly routes: Map<string, Route<Context>>;
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, `The path has a wrong percent-encoding: '${segment}'`);
  }
}

/** Finds the route for a request. A path that ends with a slash means the same as one that does not. */
export class Router<Context> {
  private readonly endpoints = new Map<string, Endpoint<Context>>();
  private readonly byLength = new Map<number, Endpoint<Context>[]>();
  private readonly readParam: (name: string, value: string) => string;

  /** `readParam` checks the decoded value of a path parameter and returns the value for the handler. */
  constructor(readParam: (name: string, value: string) => string) {
    this.readParam = readParam;
  }

  add(routes: Iterable<Route<Context>>): this {
    for (const route of routes) {
      let endpoint = this.endpoints.get(route.path);
      if (!endpoint) {
        const segments = route.path
          .split('/')
          .slice(1)
          .map((segment) => ({ name: segment.replace(/^\{(.*)\}$/, '$1'), isParam: segment.startsWith('{') }));
        endpoint = { segments, routes: new Map() };
        this.endpoints.set(route.path, endpoint);
        this.byLength.set(segments.length, [...(this.byLength.get(segments.length) ?? []), endpoint]);
      }
      endpoint.routes.set(route.method, route);
    }
    return this;
  }

  /**
   * Throws an error with status 404 for an unknown path and one with status 405 for a method that the path does
   * not have. Returns the allowed methods for `OPTIONS`.
   */
  match(method: string, pathname: string): Match<Context> | string {
    const sent = pathname.replace(/\/$/, '').split('/').slice(1);
    const endpoint = this.byLength
      .get(sent.length)
      ?.find(({ segments }) => segments.every(({ name, isParam }, i) => (isParam ? sent[i] !== '' : name === sent[i])));
    if (!endpoint) throw new NotFoundError('HTTP 404 Not Found');
    const { segments, routes } = endpoint;
    const allowed = [...routes.keys(), 'OPTIONS'].sort();
    if (method === 'OPTIONS') return (routes.has('GET') ? ['HEAD', ...allowed] : allowed).join(', ');
    const route = routes.get(method === 'HEAD' ? 'GET' : method);
    if (!route) throw new HttpError(405, 'HTTP 405 Method Not Allowed', { Allow: allowed.join(',') });
    const params: Record<string, string> = {};
    segments.forEach(({ name, isParam }, i) => {
      if (isParam) params[name] = this.readParam(name, decode(sent[i]!));
    });
    return { route, params };
  }
}

/** The path of a route with these parameters. */
export function pathOf(route: string, params: Readonly<Record<string, string>>): string {
  return route.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(params[name]!));
}
