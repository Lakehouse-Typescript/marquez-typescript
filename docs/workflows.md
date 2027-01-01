# Marquez server and lineage workflows

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Start a server](#start-a-server) · [Send events](#send-events) · [Ask questions](#ask-questions) · [Put it into your app](#put-it-into-your-app) · [Use it in tests](#use-it-in-tests) · [Speed](#speed)

## Start a server

The installed command is `marquez`. Its aliases are `marquez-ts` and `marquez-typescript`.

Run the CLI from your project directory. The UI and API share port `5000` by
default, and health checks use port `5001`. If another local service already
uses port `5000`, the [in-process example](../README.md#quick-start) runs independently of both ports.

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

Every setting is in [docs/configuration.md](configuration.md).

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

### Replay dataset updates

Marquez uses `eventTime` to select the current dataset version across producing jobs
and standalone dataset events. A batch job publishes its outputs at completion.
A manual dataset `PUT` uses the server time. For equal timestamps, the last
publication wins. Inspect `lastModifiedAt` with
`getDataset` and follow earlier versions with `listDatasetVersions`.

To trace a historical read, send the producer's exact `facets.version.datasetVersion`
string on the input. Marquez links the run to that snapshot and keeps the latest
published schema intact. A version first observed by a reader gets its own identity.
Retries keep their original binding, including when a producer arrives later.
Send measurements in `inputFacets` to read them back from `getRun`.

Send just the metadata that changed. A name-only read preserves the dataset
description. An update that omits the schema keeps the known fields. Send
`schema.fields: []` to publish an empty schema.

### Send a batch

Use `POST /api/v1/lineage/batch` for a JSON array of run, job and dataset
events. Marquez processes them in order and returns HTTP 200 with a summary.
Each entry in `failed_events` identifies the original zero-based index, the
reason and whether a retry can help.

```ts
import { MarquezClient } from 'marquez-typescript/client';

const client = new MarquezClient();
const event = {
  producer: 'https://example.com/jobs',
  job: { namespace: 'shop', name: 'daily_sales' },
  run: { runId: crypto.randomUUID() },
};
const report = await client.emitBatch([
  { ...event, eventType: 'START', eventTime: '2026-01-01T10:00:00Z' },
  { ...event, eventType: 'COMPLETE', eventTime: '2026-01-01T10:00:05Z' },
]);
console.log(report?.summary);
```

Use `marquez.ingestBatch(events)` for the same report in process. Retry only
entries marked `retriable`. The event log and lineage model are written
independently, so a retry can add another copy to the log.

### Run event validation

Set `strictRunEvents: true` in the server YAML or the options for
`Marquez.create` to require a UUID run ID and a standard uppercase event type.
The server validates both fields before ingestion. A single event receives
HTTP 422 for values outside that format. A batch reports those events by
index and continues with the next one. The default accepts external run identifiers.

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

Use the client status code to guide the next request.

```ts
import { MarquezClient, MarquezError } from 'marquez-typescript/client';

const marquez = new MarquezClient();
try {
  await marquez.getDataset('postgres://db:5432', 'shop.public.orders');
} catch (error) {
  if (error instanceof MarquezError && error.code === 'NOT_FOUND') console.log('Ready to register this table');
  else throw error;
}
```

GraphQL is at `/api/v1-beta/graphql`, and `marquez.graphql(query)` calls it.

### Trace a reported value

`getDataset` and `listDatasets` show the column lineage of each published version.
For a report built from an earlier source version, `getColumnLineage` follows
the exact versions the report read. Save the report's `currentVersion` to
repeat the same lookup after a refresh.

```ts
import { datasetFieldNode, MarquezClient } from 'marquez-typescript/client';

const client = new MarquezClient();
const report = await client.getDataset('shop', 'daily_sales');
const total = datasetFieldNode('shop', 'daily_sales', 'total');
if (report.currentVersion) {
  const { graph } = await client.getColumnLineage(`${total}#${report.currentVersion}`);
  for (const node of graph) console.log(node.id, node.data.inputFields);
}
```

A pinned graph includes a version in each field ID. In a current graph,
Marquez adds version suffixes when two branches use different versions of
the same field. Use `{ withDownstream: true }` on a current field to include
published consumers of that version.

### Trace one run

Use the OpenLineage run ID to trace all the output versions recorded for
that run in one request. Each column ID includes the Marquez version it
belongs to. This keeps the graph tied to the original run as later jobs
publish new versions.

```ts
import { MarquezClient, runNode } from 'marquez-typescript/client';

const client = new MarquezClient();
const run = await client.getRun('0196464e-eef9-7b4e-bc3d-f00eeca1fcee');
for (const { datasetVersionId, facets } of run.outputDatasetVersions) {
  console.log(datasetVersionId.name, facets['outputStatistics']);
}
const { graph } = await client.getColumnLineage(runNode(run.id));
for (const node of graph) console.log(node.id, node.data.inputFields);
```

Marquez uses the newest event time for each input and output facet on
each version. A delayed start preserves the completed row count. For
reports with equal event times, the latest arrival wins. A producer's
external version stays in the dataset's `version.datasetVersion` facet.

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

It stores the same rows as Marquez for the same events and upgrades databases of older versions. 117 of the 120 integration tests of Marquez's HTTP API pass, and the other three look at names of Java classes. [docs/compatibility.md](compatibility.md) has the details and the things that work better here.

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

A delayed `START` can fill in the start time and duration of a completed run.
Marquez keeps the latest transition by event time. At the same timestamp,
`COMPLETE`, `FAIL` and `ABORT` take precedence over progress events. For
two terminal events at the same time, the last one received sets the state.
When an older batch arrives again, job filters and the lineage graph continue
to follow the newest run. Each historical run keeps its own version and
dataset links.

```sh
npx --no-install vitest run test/ingest.test.ts
```
