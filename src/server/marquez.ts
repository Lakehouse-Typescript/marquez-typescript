import { readPathParam } from '../api/context.ts';
import type { Context, Settings } from '../api/context.ts';
import { receive, receiveBatch } from '../api/receive.ts';
import { REST_ROUTES } from '../api/rest.ts';
import { V2BETA_ROUTES } from '../api/v2beta.ts';
import type { LineageBatchResult, LineageEvent } from '../client/event.ts';
import type { Database, Queryable, QueryResult, Session, SqlValue } from '../db/driver.ts';
import { sqlState } from '../db/driver.ts';
import { migrate, pendingMigrations, PendingMigrationsError } from '../db/migrate.ts';
import type { MigrateOptions } from '../db/migrate.ts';
import { GRAPHQL_ROUTES } from '../graphql/routes.ts';
import { Router } from '../http/router.ts';
import type { Route } from '../http/router.ts';
import type { Tag } from '../model.ts';
import { readEvent } from '../openlineage/event.ts';
import type { SearchIndex } from '../search/search-index.ts';
import { findNamespace, upsertNamespace } from '../store/namespaces.ts';
import { upsertTag } from '../store/tags.ts';
import { HttpError, InvalidArgumentError, ValidationError } from '../util/errors.ts';
import { parseSentJson, stringifyJson } from '../util/json.ts';
import { ANONYMOUS_OWNER, DEFAULT_NAMESPACE } from '../util/names.ts';
import { handleAdmin, metricsResponse } from './admin.ts';
import { SILENT } from './logger.ts';
import type { Logger } from './logger.ts';
import { Metrics } from './metrics.ts';

export interface MarquezOptions extends Settings {
  /** Where the metadata is stored, for example a `PostgresDatabase` or a `PgliteDatabase`. */
  readonly database: Database;
  /** Create or update the tables at the start. The default is `true`. */
  readonly migrate?: boolean | undefined;
  /** Where the history of the tables is kept. */
  readonly migrations?: Pick<MigrateOptions, 'table' | 'installedBy'> | undefined;
  /** Tags that exist from the start. */
  readonly tags?: readonly { readonly name: string; readonly description?: string | null }[] | undefined;
  /** Where jobs and datasets are found by their facets, for example an `OpenSearch`. */
  readonly search?: SearchIndex | undefined;
  /** Whether to answer GraphQL queries. The default is `true`. */
  readonly graphql?: boolean | undefined;
  /** Where to write what happens, for example `console`. The default is nowhere. */
  readonly logger?: Logger | undefined;
}

const SERVICE_ROUTES: readonly Route<Context>[] = ['/metrics', '/v2beta/metrics'].map((path) => ({
  method: 'GET',
  path,
  handle: ({ metrics, db }) => metricsResponse(metrics, db),
}));

const DEFAULT_NAMESPACE_DESCRIPTION =
  'The default global namespace for dataset, job, and run metadata not belonging to a user-specified namespace.';

const errorResponse = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response =>
  new Response(stringifyJson(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/** Measures the statements of one request. */
class ObservedDatabase implements Database {
  private readonly inner: Database;
  private readonly observe: (seconds: number) => void;

  constructor(inner: Database, observe: (seconds: number) => void) {
    this.inner = inner;
    this.observe = observe;
  }

  private async timed(db: Queryable, text: string, params?: readonly SqlValue[]): Promise<QueryResult> {
    const start = performance.now();
    try {
      return await db.query(text, params);
    } finally {
      this.observe((performance.now() - start) / 1000);
    }
  }

  query(text: string, params?: readonly SqlValue[]): Promise<QueryResult> {
    return this.timed(this.inner, text, params);
  }

  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.inner.transaction((tx) => work({ query: (text, params) => this.timed(tx, text, params) }));
  }

  session<T>(work: (session: Session) => Promise<T>): Promise<T> {
    return this.inner.session(work);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

/**
 * A Marquez server without a port: it answers web standard requests.
 *
 * ```ts
 * const marquez = await Marquez.create({ database: await PgliteDatabase.open('./data') });
 * const response = await marquez.fetch(new Request('http://localhost/api/v1/namespaces'));
 * ```
 */
export class Marquez implements AsyncDisposable {
  readonly database: Database;
  readonly metrics = new Metrics();
  private readonly settings: Settings;
  private readonly logger: Logger;
  private readonly search: SearchIndex | undefined;
  private readonly router: Router<Context>;

  private constructor(options: MarquezOptions) {
    this.database = options.database;
    this.logger = options.logger ?? SILENT;
    this.search = options.search;
    this.settings = { hiddenNamespaces: options.hiddenNamespaces, strictRunEvents: options.strictRunEvents };
    this.router = new Router<Context>(readPathParam).add(REST_ROUTES).add(V2BETA_ROUTES).add(SERVICE_ROUTES);
    if (options.graphql ?? true) this.router.add(GRAPHQL_ROUTES);
  }

  /** Prepares the database and starts to answer requests. */
  static async create(options: MarquezOptions): Promise<Marquez> {
    const { database, migrations, logger = SILENT } = options;
    if (options.migrate ?? true) {
      const applied = await migrate(database, migrations);
      if (applied.length > 0) logger.info(`Applied ${applied.length} migrations to the database`);
    } else {
      const pending = await pendingMigrations(database, migrations);
      if (pending.length > 0) throw new PendingMigrationsError(pending);
    }
    if (!(await findNamespace(database, DEFAULT_NAMESPACE))) {
      await upsertNamespace(database, DEFAULT_NAMESPACE, ANONYMOUS_OWNER, DEFAULT_NAMESPACE_DESCRIPTION);
    }
    for (const { name, description = null } of options.tags ?? []) {
      await upsertTag(database, { name, description } satisfies Tag);
    }
    return new Marquez(options);
  }

  /** Answers a request. It never rejects: a problem becomes a response with an error status. */
  readonly fetch = async (request: Request): Promise<Response> => {
    const start = performance.now();
    const url = new URL(request.url);
    let path = 'unknown';
    let response: Response;
    try {
      const match = this.router.match(request.method, url.pathname);
      if (typeof match === 'string') {
        response = new Response(match, { headers: { 'Content-Type': 'text/plain', Allow: match.replaceAll(' ', '') } });
      } else {
        path = match.route.path;
        const labels = { http_method: request.method, http_path: path };
        const db = new ObservedDatabase(this.database, (seconds) => this.metrics.statements.observe(labels, seconds));
        const { metrics, settings, logger, search } = this;
        response = await match.route.handle({ request, url, db, metrics, settings, logger, search }, match.params);
      }
    } catch (error) {
      response = this.toErrorResponse(error, request, url);
    }
    if (request.method === 'HEAD') response = new Response(null, response);
    this.metrics.requests.observe({ method: request.method, path, status: String(response.status) }, (performance.now() - start) / 1000);
    return response;
  };

  /** Answers the requests of operators: `/ping`, `/healthcheck` and `/metrics`. Serve it on a port of its own. */
  readonly admin = (request: Request): Promise<Response> => handleAdmin(request, this.database, this.metrics);

  /** Stores an OpenLineage event and applies it, like `POST /api/v1/lineage`. */
  async ingest(event: LineageEvent): Promise<void> {
    const { database: db, metrics, search, logger } = this;
    await receive({ db, metrics, search, logger }, readEvent(parseSentJson(JSON.stringify(event)), this.settings.strictRunEvents));
  }

  /** Applies a batch in input order and reports the outcome of each failed event. */
  async ingestBatch<const Events extends readonly LineageEvent[]>(events: Events): Promise<LineageBatchResult> {
    const { database: db, metrics, search, logger, settings } = this;
    return receiveBatch({ db, metrics, search, logger, settings }, parseSentJson(JSON.stringify(events)));
  }

  private toErrorResponse(error: unknown, request: Request, url: URL): Response {
    if (error instanceof ValidationError) return errorResponse(error.status, { errors: error.errors });
    if (error instanceof HttpError) return errorResponse(error.status, { code: error.status, message: error.message }, error.headers);
    // Class 22 of the SQLSTATE codes stands for values that the database cannot take.
    if (error instanceof InvalidArgumentError || sqlState(error)?.startsWith('22')) {
      return errorResponse(400, { code: 400, message: (error as Error).message });
    }
    const id = crypto.randomUUID();
    this.logger.error(`Error handling a request (ID ${id}): ${request.method} ${url.pathname}${url.search}`, error);
    return errorResponse(500, { code: 500, message: `There was an error processing your request. It has been logged (ID ${id}).` });
  }

  /** Closes the database. */
  close(): Promise<void> {
    return this.database.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
