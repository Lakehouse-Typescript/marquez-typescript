import { afterAll, beforeAll, expect, it } from 'vitest';

import type { MarquezClient } from '../src/index.ts';
import { Marquez } from '../src/index.ts';
import { runEvent, schemaOf, start } from './support.ts';

let server: Awaited<ReturnType<typeof start>>;
let client: MarquezClient;
beforeAll(async () => {
  server = await start();
  client = server.client;
  await client.emit(runEvent({ run: 1, job: 'first', outputs: { a: { schema: schemaOf('id', 'name') } } }));
  await client.emit(runEvent({ run: 2, job: 'second', at: '2026-01-01T13:00:00Z', inputs: { a: { schema: schemaOf('id', 'name') } }, outputs: { b: {} } }));
});
afterAll(() => server.marquez.close());

it('answers nested questions', async () => {
  const data = await client.graphql(`{
    job(namespace: "etl", name: "second") {
      name
      type
      namespace { name }
      currentVersion { latestRun { currentState } inputs { name fields { name type } } outputs { name } }
    }
    dataset(namespace: "db", name: "a") { name jobVersionAsInput { job { name } } currentVersion { fields { name } } }
  }`);
  expect(data).toEqual({
    job: {
      name: 'second',
      type: 'BATCH',
      namespace: { name: 'etl' },
      currentVersion: {
        latestRun: { currentState: 'COMPLETED' },
        inputs: [{ name: 'a', fields: [{ name: 'id', type: 'VARCHAR' }, { name: 'name', type: 'VARCHAR' }] }],
        outputs: [{ name: 'b' }],
      },
    },
    dataset: { name: 'a', jobVersionAsInput: [{ job: { name: 'second' } }], currentVersion: { fields: [{ name: 'id' }, { name: 'name' }] } },
  });
});

it('follows lineage', async () => {
  const { lineageFromJob } = await client.graphql<{ lineageFromJob: { graph: unknown[] } }>(
    '{ lineageFromJob(namespace: "etl", name: "first", depth: 10) { graph { __typename ... on JobLineageEntry { name } ... on DatasetLineageEntry { name } } } }',
  );
  expect(lineageFromJob.graph).toHaveLength(4);
  expect(lineageFromJob.graph).toContainEqual({ __typename: 'DatasetLineageEntry', name: 'b' });
});

const post = async (body: unknown) => {
  const request = new Request('http://marquez.test/api/v1-beta/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const response = await server.marquez.fetch(request);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

it('answers several questions at once', async () => {
  const { body } = await post([{ query: '{ jobs { name } }' }, { query: '{ nothing }' }]);
  expect(body).toMatchObject([{ data: { jobs: [{ name: expect.any(String) }, { name: expect.any(String) }] } }, { errors: [{ message: expect.stringContaining('nothing') }] }]);
  expect(await post({})).toMatchObject({ status: 400, body: { message: expect.any(String) } });
});

it('can be turned off', async () => {
  const marquez = await Marquez.create({ database: server.database, graphql: false });
  expect((await marquez.fetch(new Request('http://marquez.test/graphql-playground'))).status).toBe(404);
  expect((await server.marquez.fetch(new Request('http://marquez.test/graphql-playground'))).status).toBe(200);
});
