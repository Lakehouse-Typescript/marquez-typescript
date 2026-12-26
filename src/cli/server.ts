import { resolve } from 'node:path';
import process from 'node:process';

import type { Database } from '../db/driver.ts';
import { PgliteDatabase } from '../db/pglite.ts';
import { PostgresDatabase } from '../db/postgres.ts';
import { startJobs } from '../jobs/scheduler.ts';
import { serve } from '../node.ts';
import type { RequestHandler, RunningServer } from '../node.ts';
import { OpenSearch } from '../search/opensearch.ts';
import type { Logger } from '../server/logger.ts';
import { Marquez } from '../server/marquez.ts';
import type { Metrics } from '../server/metrics.ts';
import { webUi } from '../web-ui.ts';
import type { DatabaseConfig, Listener, ServerConfig } from './config.ts';

const describe = (config: DatabaseConfig): string =>
  config.kind === 'postgres'
    ? `PostgreSQL at ${config.options.host}:${config.options.port}/${config.options.database}`
    : config.folder === undefined
      ? 'an embedded database in memory'
      : `an embedded database in ${resolve(config.folder)}`;

/** Opens the database of a configuration, and waits until it accepts connections. */
export async function openDatabase({ database: config, connectRetries }: ServerConfig, logger: Logger): Promise<Database> {
  logger.info(`Using ${describe(config)}`);
  if (config.kind === 'pglite') return PgliteDatabase.open(config.folder);
  const database = new PostgresDatabase(config.options);
  for (let tries = 0; ; tries++) {
    try {
      await database.query('SELECT 1');
      return database;
    } catch (error) {
      const starting = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|57P03/.test(`${(error as { code?: string }).code} ${(error as Error).message}`);
      if (!starting || tries >= connectRetries) {
        await database.close();
        throw error;
      }
      if (tries === 0) logger.info(`Waiting for the database: ${(error as Error).message}`);
      await new Promise((done) => setTimeout(done, 1000));
    }
  }
}

/** Adds what an operator wants to know about this process and its connections. */
function observeProcess(metrics: Metrics, database: Database): void {
  metrics.observe('process_start_time_seconds', 'Start time of the process since unix epoch in seconds.', () => performance.timeOrigin / 1000);
  metrics.observe('process_cpu_seconds_total', 'Total user and system CPU time spent in seconds.', () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1e6;
  }, 'counter');
  metrics.observe('process_resident_memory_bytes', 'Resident memory size in bytes.', () => process.memoryUsage.rss());
  metrics.observe('nodejs_heap_size_used_bytes', 'Used size of the heap in bytes.', () => process.memoryUsage().heapUsed);
  if (database instanceof PostgresDatabase) {
    metrics.observe('marquez_db_connections_open', 'Open database connections.', () => database.stats.open);
    metrics.observe('marquez_db_connections_idle', 'Database connections that are not in use.', () => database.stats.idle);
    metrics.observe('marquez_db_connections_waiting', 'Requests that wait for a database connection.', () => database.stats.waiting);
  }
}

const logRequests =
  (handler: RequestHandler, logger: Logger): RequestHandler =>
  async (request) => {
    const start = performance.now();
    const response = await handler(request);
    const { pathname, search } = new URL(request.url);
    logger.info(`${request.method} ${pathname}${search} ${response.status} ${(performance.now() - start).toFixed(1)} ms`);
    return response;
  };

export interface RunningMarquez extends AsyncDisposable {
  readonly marquez: Marquez;
  /** Where the API and the web UI are. */
  readonly servers: readonly RunningServer[];
  /** Where `/healthcheck`, `/ping` and `/metrics` are. */
  readonly adminServers: readonly RunningServer[];
  /** Answers the requests that are under way, then stops everything. */
  close(): Promise<void>;
}

/** Starts everything that a configuration asks for. */
export async function startServer(config: ServerConfig, logger: Logger): Promise<RunningMarquez> {
  const database = await openDatabase(config, logger);
  const servers: RunningServer[] = [];
  const closeServers = (): Promise<unknown> => Promise.all(servers.map((server) => server.close()));
  try {
    const search = config.search && new OpenSearch(config.search);
    const marquez = await Marquez.create({
      database,
      migrate: config.migrateOnStartup,
      migrations: config.migrations,
      tags: config.tags,
      graphql: config.graphql,
      hiddenNamespaces: config.hiddenNamespaces,
      strictRunEvents: config.strictRunEvents,
      search,
      logger,
    });
    observeProcess(marquez.metrics, database);
    if (search && !(await search.ping())) logger.error(`The search index at ${config.search!.url} does not answer yet`);

    const ui = config.webUi ? webUi({ advancedSearch: search !== undefined }) : undefined;
    const app: RequestHandler = ui ? async (request) => (await ui(request)) ?? marquez.fetch(request) : marquez.fetch;
    const listen = async (handler: RequestHandler, listeners: readonly Listener[]): Promise<RunningServer[]> => {
      const started: RunningServer[] = [];
      for (const listener of listeners) {
        const server = await serve(handler, listener);
        servers.push(server);
        started.push(server);
      }
      return started;
    };
    const applications = await listen(config.logging.requests ? logRequests(app, logger) : app, config.application);
    const admins = await listen(marquez.admin, config.admin);
    const jobs = startJobs(database, { retention: config.retention, logger });
    logger.info(`Marquez is ready at ${applications.map(({ url }) => url).join(', ')}`);
    if (admins.length > 0) logger.info(`Health and metrics are at ${admins.map(({ url }) => url).join(', ')}`);
    const close = async (): Promise<void> => {
      await Promise.all([closeServers(), jobs.stop()]);
      await marquez.close();
    };
    return { marquez, servers: applications, adminServers: admins, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    await closeServers();
    await database.close();
    throw error;
  }
}
