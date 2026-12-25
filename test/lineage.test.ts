import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetFieldNode, datasetNode, jobNode } from '../src/index.ts';
import type { MarquezClient } from '../src/index.ts';
import { facet, runEvent, schemaOf, start, uuid } from './support.ts';

let server: Awaited<ReturnType<typeof start>>;
let client: MarquezClient;

/** `raw` -> clean -> `clean` -> sum -> `totals` -> report, and other -> `other`. */
beforeAll(async () => {
  server = await start();
  client = server.client;
  const from = (table: string, field: string) => ({ inputFields: [{ namespace: 'db', name: table, field, transformations: [{ type: 'DIRECT', subtype: 'IDENTITY', description: 'copy', masking: false }] }] });
  const step = (run: number, job: string, inputs: object, outputs: object) =>
    client.emit(runEvent({ run, job, at: `2026-01-01T1${run}:00:00Z`, inputs: inputs as never, outputs: outputs as never }));
  await step(1, 'clean', { raw: { schema: schemaOf('id', 'email') } }, {
    clean: { schema: schemaOf('id', 'mail'), columnLineage: facet({ fields: { id: from('raw', 'id'), mail: from('raw', 'email') } }) },
  });
  await step(2, 'sum', { clean: { schema: schemaOf('id', 'mail') } }, { totals: { schema: schemaOf('user'), columnLineage: facet({ fields: { user: from('clean', 'mail') } }) } });
  await step(3, 'report', { totals: { schema: schemaOf('user') } }, {});
  await step(4, 'other', {}, { other: {} });
});
afterAll(() => server.marquez.close());

const ids = (graph: readonly { readonly id: string }[]): string[] => graph.map(({ id }) => id).sort();

describe('the lineage of jobs and datasets', () => {
  it('has everything that is connected', async () => {
    const { graph } = await client.getLineage(datasetNode('db', 'clean'));
    expect(ids(graph)).toEqual([
      ...['clean', 'raw', 'totals'].map((name) => datasetNode('db', name)),
      ...['clean', 'report', 'sum'].map((name) => jobNode('etl', name)),
    ]);
    const clean = graph.find(({ id }) => id === datasetNode('db', 'clean'))!;
    expect(clean.type).toBe('DATASET');
    expect(clean.inEdges).toEqual([{ origin: jobNode('etl', 'clean'), destination: clean.id }]);
    expect(clean.outEdges).toEqual([{ origin: clean.id, destination: jobNode('etl', 'sum') }]);
  });

  it('stops at the depth', async () => {
    const { graph } = await client.getLineage(jobNode('etl', 'clean'), { depth: 1 });
    expect(ids(graph)).toContain(jobNode('etl', 'sum'));
    expect(ids(graph)).not.toContain(jobNode('etl', 'report'));
  });

  it('says which node is unknown', async () => {
    await expect(client.getLineage(jobNode('etl', 'nothing'))).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(client.getLineage('nonsense')).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('nonsense') });
  });
});

describe('the lineage of columns', () => {
  it('goes upstream', async () => {
    const { graph } = await client.getColumnLineage(datasetFieldNode('db', 'totals', 'user'), { depth: 20 });
    expect(ids(graph)).toEqual([['clean', 'mail'], ['raw', 'email'], ['totals', 'user']].map(([table, field]) => datasetFieldNode('db', table!, field!)));
    const user = graph.find(({ id }) => id.endsWith(':user'))!;
    expect(user.data).toMatchObject({ namespace: 'db', dataset: 'totals', field: 'user', inputFields: [{ dataset: 'clean', field: 'mail', transformationType: 'IDENTITY', transformationDescription: 'copy' }] });
  });

  it('goes downstream when asked to', async () => {
    const id = datasetFieldNode('db', 'raw', 'email');
    expect(ids((await client.getColumnLineage(id, { depth: 20 })).graph)).not.toContain(datasetFieldNode('db', 'totals', 'user'));
    expect(ids((await client.getColumnLineage(id, { depth: 20, withDownstream: true })).graph)).toContain(datasetFieldNode('db', 'totals', 'user'));
  });

  it('is part of a dataset', async () => {
    const { columnLineage } = await client.getDataset('db', 'clean');
    expect(columnLineage?.map(({ name, inputFields }) => [name, inputFields.map(({ field }) => field)])).toEqual([['id', ['id']], ['mail', ['email']]]);
  });
});

it('finds the runs a run depends on', async () => {
  const { runs } = await client.getUpstreamRuns(uuid(3));
  expect(runs.map(({ run }) => run.id)).toEqual([uuid(3), uuid(2), uuid(1)]);
  expect((await client.getUpstreamRuns(uuid(3), { depth: 1 })).runs).toHaveLength(2);
});
