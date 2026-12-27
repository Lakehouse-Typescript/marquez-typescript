# Marquez TypeScript — OpenLineage metadata and lineage graphs

Collect OpenLineage events and trace how jobs connect datasets with a TypeScript implementation of Marquez. Explore [OpenLineage](https://openlineage.io) metadata through the [Marquez](https://marquezproject.ai) web UI, REST API, or GraphQL. Run in memory or store events in PostgreSQL.

Node.js 22.15.0+ · [`marquez-typescript` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [Embedded use](#put-it-into-your-app) · [Features](https://github.com/Lakehouse-Typescript/marquez-typescript/blob/main/FEATURES.md) · [Web UI](#start-a-server) · [Send events](#send-events) · [Development](#development) · [License](#license)

## Quick start

Install the package in your project.

```sh
npm install marquez-typescript
```

Save the example as `shop.mjs` in your project and run `node shop.mjs`.
The first line prints the owner, `Ada`. The next line lists the first page
of namespaces, including `shop`.

The example uses PGlite, an optional dependency included by default in an npm
install. Passing `app.fetch` to `MarquezClient` keeps requests in process.
Reuse the same application to test a sequence of lineage events and close it
in `finally`.

```js
import { Marquez, MarquezClient } from 'marquez-typescript';
import { PgliteDatabase } from 'marquez-typescript/pglite';

const app = await Marquez.create({ database: await PgliteDatabase.open() });
try {
  const client = new MarquezClient({ fetch: app.fetch });
  await client.createNamespace('shop', { ownerName: 'Ada' });
  console.log((await client.getNamespace('shop')).ownerName);
  const { items } = await client.listNamespaces({ limit: 10 }).page();
  console.log(items.map(({ name }) => name));
} finally {
  await app.close();
}
```

Next, [record a job using the OpenLineage SDK](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/openlineage-marquez.md)
and read its name back from Marquez. The example runs in memory.

## Start a server

The installed command is `marquez`. Its aliases are `marquez-ts` and `marquez-typescript`.

Run the CLI from your project directory. The UI and API share port `5000` by
default, and health checks use port `5001`. If another local service already
uses port `5000`, the [in-process example](#quick-start) runs independently of both ports.

```sh
npx marquez
```

Open <http://localhost:5000> for the web UI. The metadata is in `./marquez-data`.

To use an existing PostgreSQL database, set `POSTGRES_PASSWORD` in your shell
and start the server with the matching host, database, and user.

```sh
POSTGRES_HOST=localhost POSTGRES_DB=marquez POSTGRES_USER=marquez npx marquez
```

To use a Marquez configuration file, start the server with its path.

```sh
npx marquez server marquez.yml
```

With the server running, open another terminal in the same directory and seed ten sample jobs.

```sh
npx marquez metadata --jobs 10 --runs-per-job 5
npx marquez seed --metadata metadata.json
```

Every setting is in [docs/configuration.md](docs/configuration.md).

## Send events

Point an OpenLineage integration such as Airflow, Spark, dbt, or Flink at
`http://localhost:5000/api/v1/lineage`, or send an event from the client below.

Keep the server running. In another terminal, save the script as `event.mjs`
in the same directory and run `node event.mjs`. Look for `daily_sales` in the web UI.

```js
import { MarquezClient } from 'marquez-typescript/client';

const marquez = new MarquezClient({ url: 'http://localhost:5000' });

await marquez.emit({
  eventType: 'COMPLETE',
  eventTime: new Date(),
  run: { runId: crypto.randomUUID() },
  job: { namespace: 'shop', name: 'daily_sales' },
  inputs: [{ namespace: 'postgres://db:5432', name: 'shop.public.orders' }],
  outputs: [{ namespace: 'postgres://db:5432', name: 'shop.public.sales' }],
  producer: 'https://github.com/my-team/jobs',
});
```

Events of the [openlineage](https://www.npmjs.com/package/openlineage) package fit in as they are.

### Run event validation

Set `strictRunEvents: true` in the server YAML or the options for
`Marquez.create` to require a UUID run ID and a standard uppercase event type.
The server validates both fields before ingestion and returns HTTP 422 for
values outside that format. The default accepts external run identifiers.

## Ask questions

```ts
import { datasetNode, MarquezClient } from 'marquez-typescript/client';

const marquez = new MarquezClient({ url: 'http://localhost:5000' });

// What depends on this table?
const { graph } = await marquez.getLineage(datasetNode('postgres://db:5432', 'shop.public.orders'), { depth: 5 });
for (const node of graph) console.log(node.type, node.data.name);

// Use page() for one request, all() to collect every page, or iterate lazily.
const { items, totalCount } = await marquez.listJobs('shop', { limit: 10 }).page();
console.log(`${items.length} of ${totalCount} jobs`);
for await (const job of marquez.listJobs('shop')) console.log(job.name, job.latestRun?.state);
```

Use `marquez.with({ signal: controller.signal })` to scope a listing to an
`AbortController`. Calling `controller.abort()` cancels a pending response and
stops iteration before the next item, even within a page already in memory.
When constructing a `Listing` directly, pass the signal as the third argument
to `new Listing(load, { limit: 10 }, controller.signal)`.

Errors say what happened:

```ts
import { MarquezClient, MarquezError } from 'marquez-typescript/client';

const marquez = new MarquezClient();
try {
  await marquez.getDataset('postgres://db:5432', 'shop.public.orders');
} catch (error) {
  if (error instanceof MarquezError && error.code === 'NOT_FOUND') console.log('Nobody uses this table yet');
  else throw error;
}
```

GraphQL is at `/api/v1-beta/graphql`, and `marquez.graphql(query)` calls it.

## Put it into your app

```ts
import { Marquez, startJobs } from 'marquez-typescript';
import { serve, webUi } from 'marquez-typescript/node';
import { PostgresDatabase } from 'marquez-typescript/postgres';

const database = new PostgresDatabase({ url: 'postgres://marquez:secret@localhost:5432/marquez' });
const marquez = await Marquez.create({ database, logger: console });
const jobs = startJobs(database, { retention: { retentionDays: 30 } });

const ui = webUi();
const server = await serve(
  async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/') && request.headers.get('Authorization') !== `Bearer ${process.env['TOKEN']}`) {
      return new Response('Who are you?', { status: 401 });
    }
    return (await ui(request)) ?? marquez.fetch(request);
  },
  { port: 5000 },
);

process.once('SIGTERM', async () => {
  await server.close();
  await jobs.stop();
  await marquez.close();
});
```

`marquez.fetch` is all that Hono, Next.js, `Bun.serve` or `Deno.serve` need.

## Use it in tests

Run the server in memory and send requests directly to the application.

```ts
import { Marquez, MarquezClient } from 'marquez-typescript';
import { PgliteDatabase } from 'marquez-typescript/pglite';

await using marquez = await Marquez.create({ database: await PgliteDatabase.open() });
const client = new MarquezClient({ fetch: marquez.fetch });

await client.createNamespace('shop', { ownerName: 'me' });
console.log((await client.getNamespace('shop')).ownerName);
```

In a browser, `PgliteDatabase.open('idb://marquez')` keeps the metadata in IndexedDB.

## Speed

The same events and questions for both servers, on the same machine with the same PostgreSQL. An event has four tables with 20 columns each and column lineage.

| | marquez-typescript | Marquez 0.51 |
|---|---:|---:|
| Events per second, one client | 40 | 6 |
| Events per second, eight clients | 103 | 19 |
| Page of 100 jobs | 47 ms | 3,027 ms |
| Job | 9 ms | 49 ms |
| Page of 100 datasets | 103 ms | 688 ms |
| Dataset | 11 ms | 28 ms |
| Lineage, 20 steps | 103 ms | 2,253 ms |
| Column lineage, 5 steps | 87 ms | 141 ms |

Times are medians, with 800 runs of 360 jobs in the database.

## Compatibility

It stores the same rows as Marquez for the same events and upgrades databases of older versions. 117 of the 120 integration tests of Marquez's HTTP API pass, and the other three look at names of Java classes. [docs/compatibility.md](docs/compatibility.md) has the details and the things that work better here.

You need Node.js 22.15, Bun 1.2 or Deno 2 or newer, and PostgreSQL 14 or newer for your own database.

## Handle errors

Import `MarquezError` and `isMarquezError` from `marquez-typescript` or
`marquez-typescript/errors`. Use `isMarquezError(error, 'NOT_FOUND')` to
narrow a caught value and its `code` in TypeScript. The guard checks the error
class and the exact code.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Set `MARQUEZ_TEST_POSTGRES=postgres://user:password@localhost:5432/postgres` to test with PostgreSQL as well.

### Replay run events out of order

A delayed `START` can provide an earlier start time than a `RUNNING` event.
The ingestion tests check the recorded start, duration and latest run shown
for each job.

```sh
npx --no-install vitest run test/ingest.test.ts
```

## License

Apache-2.0. The SQL migrations and the web UI come from the [Marquez project](https://github.com/MarquezProject/marquez). See [NOTICE](NOTICE).

[lh-pkg]: https://www.npmjs.com/package/marquez-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
