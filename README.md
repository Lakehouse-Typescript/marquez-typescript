# Marquez TypeScript — OpenLineage events and data lineage graphs

Trace a dataset back to the jobs that produced it. Collect OpenLineage events in Node.js, store them in memory or PostgreSQL, and explore the graph through the Marquez UI, REST API or GraphQL.

Node.js 22.15+ · [`marquez-typescript` on npm](https://www.npmjs.com/package/marquez-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/marquez-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Quick start

```sh
npm install marquez-typescript
```

Save this as `shop.mjs` and run `node shop.mjs`. It creates an in-memory namespace with PGlite, included by default with npm. Expect `Ada` and a list containing `shop`.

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

## Start a server

Run `npx marquez` and open the [web UI](http://localhost:5000). The server keeps metadata in `./marquez-data`. See [server configuration](docs/configuration.md) to connect PostgreSQL.

## Send events

Point your OpenLineage integration at `http://localhost:5000/api/v1/lineage`. The [client example](docs/workflows.md#send-events) records a `daily_sales` job.

## Ask questions

[Trace downstream jobs](docs/workflows.md#ask-questions) from `shop.public.orders` or [record a run with the OpenLineage SDK](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/openlineage-marquez.md).

The SQL migrations and web UI come from the [Marquez project](https://github.com/MarquezProject/marquez).
