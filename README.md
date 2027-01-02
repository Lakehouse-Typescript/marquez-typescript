# Marquez TypeScript - Trace data lineage across jobs with OpenLineage

See which jobs produced a dataset and which jobs depend on it. Marquez collects OpenLineage events in Node.js and stores them in memory or PostgreSQL. Explore the connections in the Marquez UI or query them through REST or GraphQL.

Node.js 22.15+ · [`marquez-typescript` on npm](https://www.npmjs.com/package/marquez-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/marquez-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Quick start

Create a `shop` namespace in memory and look up its owner.

```sh
npm install marquez-typescript
```

Save this as `shop.mjs` and run `node shop.mjs`. The example uses PGlite, an optional dependency that npm installs by default.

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

You’ll see the owner, `Ada`, followed by a list of namespaces that includes `shop`.

## Start a server

Run `npx marquez` and open the [web UI](http://localhost:5000). By default, the server saves metadata in `./marquez-data`. To use PostgreSQL, follow the [server configuration guide](docs/configuration.md).

## Send events

Point your OpenLineage integration at `http://localhost:5000/api/v1/lineage`. The [client example](docs/workflows.md#send-events) records a `daily_sales` job.

## Ask questions

[Trace downstream jobs](docs/workflows.md#ask-questions) from `shop.public.orders` or [record a run with the OpenLineage SDK](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/openlineage-marquez.md).

The SQL migrations and web UI come from the [Marquez project](https://github.com/MarquezProject/marquez).

## Command line

Run `npx marquez --help` to see available options. Run `npx marquez --version` to check the installed version.

Try `npx marquez check --help` before validating a server configuration. To see a job appear in a namespace, [send a local OpenLineage event](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/openlineage-marquez.md) and look up `daily_sales`.

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/quickstart.mjs). The example uses PGlite and lists Ada as the owner of `shop`.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `marquez`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `marquez` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/marquez" --version
```
