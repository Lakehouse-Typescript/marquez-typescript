import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, expect, it } from 'vitest';

import { OpenSearch } from '../src/index.ts';
import { facet, runEvent, schemaOf, start, uuid } from './support.ts';

/** As much of OpenSearch as is needed: it keeps documents and finds them by any of their texts. */
const indices = new Map<string, Map<string, Record<string, unknown>>>();
const index = createServer(async (request, response) => {
  let text = '';
  for await (const chunk of request) text += String(chunk);
  const [, name = '', kind, id = ''] = (request.url ?? '').split('/');
  const documents = indices.get(name) ?? new Map<string, Record<string, unknown>>();
  indices.set(name, documents);
  let answer: unknown = {};
  if (kind === '_doc') documents.set(decodeURIComponent(id), JSON.parse(text) as Record<string, unknown>);
  if (kind === '_search') {
    const { query } = (JSON.parse(text) as { query: { multi_match: { query: string } } }).query.multi_match;
    const hits = [...documents.values()].filter((document) => JSON.stringify(document).includes(query));
    answer = { hits: { hits: hits.map((_source) => ({ _source, highlight: { name: [`<em>${query}</em>`] } })) } };
  }
  response.setHeader('Content-Type', 'application/json').end(JSON.stringify(answer));
});

let server: Awaited<ReturnType<typeof start>>;
let url: string;
beforeAll(async () => {
  await new Promise<void>((resolve) => index.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(index.address() as AddressInfo).port}`;
  server = await start({ search: new OpenSearch({ url }) });
});
afterAll(async () => {
  await server.marquez.close();
  index.close();
});

it('finds jobs and datasets by what their events say', async () => {
  const { client } = server;
  await client.emit(runEvent({ job: 'orders', jobFacets: { sql: facet({ query: 'SELECT secret_column' }) }, outputs: { sales: { schema: schemaOf('amount') } } }));
  const jobs = await client.searchJobs('secret_column');
  expect(jobs.hits).toMatchObject([{ run_id: uuid(1), name: 'orders', namespace: 'etl', eventType: 'COMPLETE' }]);
  expect(jobs.highlights).toEqual([{ name: ['<em>secret_column</em>'] }]);
  expect((await client.searchDatasets('amount')).hits).toMatchObject([{ name: 'sales', namespace: 'db' }]);
  expect((await client.searchDatasets('nothing')).hits).toEqual([]);
  expect([...indices.get('datasets')!.keys()]).toEqual(['DATASET:db:sales']);
});

it('stores events while the index is away', async () => {
  const search = new OpenSearch({ url: 'http://127.0.0.1:1' });
  const { client, marquez } = await start({ search });
  await client.emit(runEvent({ job: 'kept' }));
  expect(await client.getJob('etl', 'kept')).toMatchObject({ name: 'kept' });
  expect(await search.ping()).toBe(false);
  await expect(client.searchJobs('kept')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  await marquez.close();
});
