# Library

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Entry points](#entry-points) · [Faster startup for isolated tests](#faster-startup-for-isolated-tests) · [The server](#the-server) · [Regular jobs](#regular-jobs) · [Your own database driver](#your-own-database-driver) · [Your own search index](#your-own-search-index) · [The client](#the-client)

## Entry points

| Import | |
|---|---|
| `marquez-typescript` | `Marquez`, `MarquezClient`, migrations, retention, regular jobs, OpenSearch |
| `marquez-typescript/client` | only the client, small and without dependencies |
| `marquez-typescript/node` | `serve` and `webUi` |
| `marquez-typescript/postgres` | `PostgresDatabase` |
| `marquez-typescript/pglite` | `PgliteDatabase` |

## Faster startup for isolated tests

For a suite that creates many independent in-memory servers, bootstrap an empty
PGlite database and run the migrations once. Reuse its snapshot for each test.
Each open gets its own data and still checks the migration history.

```ts
import { Marquez } from 'marquez-typescript';
import { PgliteDatabase } from 'marquez-typescript/pglite';

const template = await PgliteDatabase.createTemplate();

async function startTestServer() {
  const database = await PgliteDatabase.open('memory://', { loadDataDir: template });
  return Marquez.create({ database });
}

const app = await startTestServer();
try {
  // Use app.fetch in this test.
} finally {
  await app.close();
}
```

The snapshot uses about 41 MiB with PGlite 0.6.4. Generate it for the current suite
and discard it after the run. For one server, call `PgliteDatabase.open()` directly
to create a single database.

## The server

`Marquez.create` creates or updates the tables and returns an application you can use in process or bind to a port.

```ts
import { Marquez, OpenSearch } from 'marquez-typescript';
import { serve } from 'marquez-typescript/node';
import { PostgresDatabase } from 'marquez-typescript/postgres';

const marquez = await Marquez.create({
  database: new PostgresDatabase({ url: 'postgres://marquez:secret@localhost:5432/marquez' }),
  tags: [{ name: 'PII', description: 'Personally identifiable information' }],
  hiddenNamespaces: 'tmp_.*',
  search: new OpenSearch({ url: 'http://localhost:9200' }),
  logger: console,
});

await serve(marquez.fetch, { port: 5000 });
await serve(marquez.admin, { port: 5001, host: '127.0.0.1' });
```

`marquez.ingest(event)` stores an event of the same process without HTTP.

## Regular jobs

`startJobs` refreshes the statistics every hour and deletes old metadata when you ask for it. One server is enough for that, however many share the database.

```ts
import { applyRetention, startJobs } from 'marquez-typescript';
import { PostgresDatabase } from 'marquez-typescript/postgres';

const database = new PostgresDatabase({ url: 'postgres://marquez:secret@localhost:5432/marquez' });

const jobs = startJobs(database, { retention: { retentionDays: 30, everyMinutes: 60 }, logger: console });
await jobs.stop();

// Or on your own schedule
const deleted = await applyRetention(database, { retentionDays: 30 });
console.log(`${deleted.runs} runs deleted`);
```

## Your own database driver

A `Database` runs statements with `$1` parameters and returns the text form of each value. With [pg](https://www.npmjs.com/package/pg) that is:

```ts
import type { Database, QueryResult, Session, SqlValue } from 'marquez-typescript';

interface PgClient {
  query(query: { text: string; values?: unknown[]; types?: unknown }): Promise<{ rows: Record<string, string | null>[]; rowCount: number | null }>;
  release(): void;
}
interface PgPool {
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}

const types = { getTypeParser: () => (value: string) => value };

export function fromPool(pool: PgPool): Database {
  const sessionOf = (client: PgClient): Session => {
    const session: Session = {
      async query(text: string, params: readonly SqlValue[] = []): Promise<QueryResult> {
        const { rows, rowCount } = await client.query({ text, values: [...params], types });
        return { rows, rowCount: rowCount ?? rows.length };
      },
      async execute(script) {
        await client.query({ text: script });
      },
      async transaction(work) {
        await session.execute('BEGIN');
        try {
          const result = await work(session);
          await session.execute('COMMIT');
          return result;
        } catch (error) {
          await session.execute('ROLLBACK');
          throw error;
        }
      },
    };
    return session;
  };
  const database: Database = {
    async session(work) {
      const client = await pool.connect();
      try {
        return await work(sessionOf(client));
      } finally {
        client.release();
      }
    },
    query: (text, params) => database.session((session) => session.query(text, params)),
    transaction: (work) => database.session((session) => session.transaction(work)),
    close: () => pool.end(),
  };
  return database;
}
```

Set the time zone of its connections to UTC (`options: '-c timezone=UTC'`).

## Your own search index

Implement `SearchIndex` with `index(event)`, `searchJobs(query)` and `searchDatasets(query)`, and give it to `Marquez.create({ search })`.

## The client

```ts
import { MarquezClient } from 'marquez-typescript/client';

const marquez = new MarquezClient({
  url: 'https://marquez.example.com',
  apiKey: process.env['MARQUEZ_API_KEY'],
  timeout: 10_000,
});

const today = new Date().toISOString().slice(0, 10);
const { items: failed } = await marquez.listJobs(null, { lastRunStates: ['FAILED'], limit: 20 }).page();
console.log(today, failed.map(({ namespace, name }) => `${namespace}/${name}`));

const stats = await marquez.getEventStats({ period: 'WEEK', timezone: 'Europe/Paris' });
console.log(stats.map(({ startInterval, fail }) => `${startInterval}: ${fail}`));
```

`marquez.with({ signal })` is the same client with other options, for one call or many.

| `error.code` | Next step |
|---|---|
| `NOT_FOUND` | Verify the namespace and resource identifier. |
| `INVALID_REQUEST` | Use `error.errors` to correct the request fields. |
| `UNAUTHORIZED` | Supply the credentials required by the proxy. |
| `UNAVAILABLE` | Check the server and search index readiness. |
| `SERVER_ERROR` | Review the server log for the request. |
| `GRAPHQL_ERROR` | Check the query and variables against the GraphQL schema. |
| `NETWORK_ERROR` | Verify the server address and connectivity. |
| `TIMEOUT` | Compare the response time with the configured deadline. |
