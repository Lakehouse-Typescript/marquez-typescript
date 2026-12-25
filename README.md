# marquez-typescript

[Marquez](https://marquezproject.ai) in TypeScript: the metadata server for [OpenLineage](https://openlineage.io). It collects the events of your jobs and tells you which datasets they read and write, down to single columns.

- **The whole server.** REST API, GraphQL, web UI, search, statistics, retention, metrics and the command line.
- **Works with what you have.** The same API, the same `marquez.yml` and the same PostgreSQL tables as Marquez 0.51. Point it at your database and go on.
- **Starts in seconds.** One command, with an embedded database when there is no PostgreSQL.
- **Fits into your app.** The server is a function from `Request` to `Response`. It runs on Node.js, Bun, Deno and in the browser.
- **Typed.** The client knows every answer, and errors have a `code`.

## Start a server

```sh
npx marquez-typescript
```

Open <http://localhost:5000> for the web UI. The metadata is in `./marquez-data`.

With PostgreSQL:

```sh
POSTGRES_HOST=localhost POSTGRES_DB=marquez POSTGRES_USER=marquez POSTGRES_PASSWORD=secret npx marquez-typescript
```

With the configuration file of Marquez:

```sh
npx marquez-typescript server marquez.yml
```

Some data to look at:

```sh
npx marquez-typescript metadata --jobs 10 --runs-per-job 5
npx marquez-typescript seed --metadata metadata.json
```

Every setting is in [docs/configuration.md](docs/configuration.md).

## Send events

Airflow, Spark, dbt, Flink and everything else that speaks OpenLineage sends its events to `http://localhost:5000/api/v1/lineage`. From TypeScript:

```sh
npm install marquez-typescript
```

```ts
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

## Ask questions

```ts
import { datasetNode, MarquezClient } from 'marquez-typescript/client';

const marquez = new MarquezClient({ url: 'http://localhost:5000' });

// What depends on this table?
const { graph } = await marquez.getLineage(datasetNode('postgres://db:5432', 'shop.public.orders'), { depth: 5 });
for (const node of graph) console.log(node.type, node.data.name);

// One page of a list, or all of it
const { items, totalCount } = await marquez.listJobs('shop', { limit: 10 });
console.log(`${items.length} of ${totalCount} jobs`);
for await (const job of marquez.listJobs('shop')) console.log(job.name, job.latestRun?.state);
```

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

The whole server in memory, without a port:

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

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Set `MARQUEZ_TEST_POSTGRES=postgres://user:password@localhost:5432/postgres` to test with PostgreSQL as well.

## License

Apache-2.0. The SQL migrations and the web UI come from the [Marquez project](https://github.com/MarquezProject/marquez). See [NOTICE](NOTICE).
