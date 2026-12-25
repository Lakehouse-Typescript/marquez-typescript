// Uses the built package the way an application does. Runs on Node.js, Bun and Deno:
//   npm run build && node scripts/smoke.mjs
import assert from 'node:assert/strict';

import { Marquez, MarquezClient } from 'marquez-typescript';
import { serve, webUi } from 'marquez-typescript/node';
import { PgliteDatabase } from 'marquez-typescript/pglite';
import { PostgresDatabase } from 'marquez-typescript/postgres';

const url = process.env.SMOKE_POSTGRES;
const database = url ? new PostgresDatabase({ url }) : await PgliteDatabase.open();
const marquez = await Marquez.create({ database });
const ui = webUi();
const server = await serve(async (request) => (await ui(request)) ?? marquez.fetch(request), { port: 0, host: '127.0.0.1' });
const client = new MarquezClient({ url: server.url });

const facet = { _producer: 'https://example.com', _schemaURL: 'https://openlineage.io/spec/facets/1-0-0/SchemaDatasetFacet.json' };
const dataset = (name) => ({ namespace: 'db', name, facets: { schema: { ...facet, fields: [{ name: 'id', type: 'INT' }] } } });
const runId = crypto.randomUUID();
for (const [eventType, eventTime] of [['START', '2026-01-01T12:00:00Z'], ['COMPLETE', '2026-01-01T12:00:05Z']]) {
  await client.emit({
    eventType,
    eventTime,
    run: { runId },
    job: { namespace: 'etl', name: 'daily' },
    inputs: [dataset('a')],
    outputs: [dataset('b')],
    producer: 'https://example.com',
    schemaURL: 'https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/RunEvent',
  });
}
assert.equal((await client.getRun(runId)).durationMs, 5000);
assert.equal((await client.getLineage('dataset:db:a')).graph.length, 3);
assert.deepEqual((await client.search('dail')).map(({ name }) => name), ['daily']);
const { jobs } = await client.graphql('{ jobs { name } }');
assert.deepEqual(jobs, [{ name: 'daily' }]);
assert.match(await (await fetch(server.url)).text(), /<div id="root">/);

await server.close();
await marquez.close();
console.log(`It works on ${globalThis.Deno ? `Deno ${Deno.version.deno}` : globalThis.Bun ? `Bun ${Bun.version}` : `Node.js ${process.version}`} with ${url ? 'PostgreSQL' : 'PGlite'}`);
