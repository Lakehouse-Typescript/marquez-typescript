import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetFieldNode, datasetNode, jobNode, runNode } from '../src/index.ts';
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

  it('resolves digit-leading jobs, datasets and fields in URI namespaces', async () => {
    const namespace = 'postgres://host:5432/db';
    const job = { namespace: 'airflow://prod', name: '2026_load' };
    const input = { namespace: 'db', name: 'source_2026', field: 'id' };
    const columnLineage = facet({ fields: { '123': { inputFields: [input] } } });
    await client.emit({
      ...runEvent({ run: 91, inputs: { source_2026: { schema: schemaOf('id') } } }),
      job,
      outputs: [{ namespace, name: '2026_sales', facets: { schema: schemaOf('123'), columnLineage } }],
    });

    const writer = jobNode(job.namespace, job.name);
    const table = datasetNode(namespace, '2026_sales');
    for (const id of [writer, table]) {
      expect(ids((await client.getLineage(id)).graph)).toEqual([datasetNode('db', 'source_2026'), table, writer]);
    }
    const field = datasetFieldNode(namespace, '2026_sales', '123');
    const version = (await client.getDataset(namespace, '2026_sales')).currentVersion!;
    expect(ids((await client.getColumnLineage(field)).graph)).toEqual([datasetFieldNode('db', 'source_2026', 'id'), field]);
    expect(ids((await client.getColumnLineage(`${field}#${version}`)).graph)).toContain(`${field}#${version}`);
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

describe('column lineage by version', () => {
  const field = (table: string) => datasetFieldNode('db', table, 'amount');
  const columns = (...tables: string[]) => facet({
    fields: { amount: { inputFields: tables.map(name => ({ namespace: 'db', name, field: 'amount' })) } },
  });
  const event = (run: number, output: string, ...inputs: string[]) => runEvent({
    run, job: `make_${output}`, at: new Date(Date.UTC(2026, 0, 2, 0, run)).toISOString(),
    inputs: Object.fromEntries(inputs.map(name => [name, { schema: schemaOf('amount') }])),
    outputs: { [output]: { schema: schemaOf('amount'), columnLineage: columns(...inputs) } },
  });
  const graphOf = async (id: string, withDownstream = false, depth = 10) =>
    (await client.getColumnLineage(id, { depth, withDownstream })).graph;

  it('pins all outputs of one run even after the same job replaces them', async () => {
    const original = event(71, 'receipts', 'scheduled');
    const summary = event(71, 'summary', 'scheduled');
    await client.emit({ ...original, outputs: [...original.outputs!, ...summary.outputs!] });
    const receipts = (await client.getDataset('db', 'receipts')).currentVersion!;
    const total = (await client.getDataset('db', 'summary')).currentVersion!;
    await client.emit(event(72, 'receipts', 'actual'));
    const pinned = runNode(uuid(71));
    const graph = await graphOf(pinned);
    expect(graph.map(node => node.data.dataset)).toEqual(['receipts', 'scheduled', 'summary']);
    expect(ids(graph)).toContain(`${field('receipts')}#${receipts}`);
    expect(ids(graph)).toContain(`${field('summary')}#${total}`);
    expect(graph.every(node => node.id.endsWith('#' + node.data.datasetVersion))).toBe(true);
    expect((await graphOf(runNode(uuid(72)))).map(node => node.data.dataset)).toEqual(['actual', 'receipts']);
    expect(await graphOf(pinned, false, 0)).toEqual([]);
    await expect(graphOf(pinned, true)).rejects.toMatchObject({ status: 400 });
    await expect(graphOf(runNode(uuid(999)))).rejects.toMatchObject({ status: 404 });
  });

  it('shows only the published inputs after a source changes, a run fails and an earlier run is replayed', async () => {
    const original = event(11, 'sales', 'quotes');
    await client.emit(original);
    const first = (await client.getDataset('db', 'sales')).currentVersion!;
    const firstJob = (await client.getJob('etl', 'make_sales')).currentVersion!;
    await client.emit(event(12, 'sales', 'prices', 'tax'));
    const current = (await client.getDataset('db', 'sales')).currentVersion!;
    await client.emit({ ...event(13, 'sales', 'scratch'), eventType: 'FAIL' as const });
    await client.emit(original);

    const dataset = await client.getDataset('db', 'sales');
    expect(dataset.currentVersion).toBe(current);
    expect(dataset.columnLineage?.[0]?.inputFields.map(input => input.dataset)).toEqual(['prices', 'tax']);
    const listed = (await client.listDatasets('db').all()).find(d => d.name === 'sales')!;
    expect(listed.columnLineage).toEqual(dataset.columnLineage);
    const expected = ['prices', 'sales', 'tax'].map(field);
    for (const id of [field('sales'), datasetNode('db', 'sales'), jobNode('etl', 'make_sales')]) {
      const graph = await graphOf(id);
      expect(ids(graph)).toEqual(expected);
      const output = graph.find(node => node.id === field('sales'))!;
      expect(output.data.datasetVersion).toBe(current);
      expect(output.inEdges.map(edge => edge.destination)).toEqual([field('prices'), field('tax')]);
    }
    expect(await graphOf(field('quotes'), true)).toEqual([]);
    expect(await graphOf(field('scratch'), true)).toEqual([]);
    expect(ids(await graphOf(field('prices'), true))).toEqual([field('prices'), field('sales')]);
    for (const pin of [`${field('sales')}#${first}`, `${jobNode('etl', 'make_sales')}#${firstJob}`]) {
      const graph = await graphOf(pin);
      expect(graph.map(node => node.data.dataset)).toEqual(['quotes', 'sales']);
      expect(ids(graph)).toContain(`${field('sales')}#${first}`);
    }
    expect((await graphOf(`${field('sales')}#${current}`)).map(node => node.data.dataset)).toEqual(['prices', 'sales', 'tax']);
    for (const bad of [`${field('tax')}#${first}`, `dataset:elsewhere:sales#${first}`, `job:etl:clean#${firstJob}`]) {
      await expect(graphOf(bad)).rejects.toMatchObject({ status: 404 });
    }
  });

  it('includes the links sent at completion for a version first described at start', async () => {
    const complete = event(21, 'invoices', 'fees');
    await client.emit({
      ...complete, eventType: 'START' as const, eventTime: '2026-01-02T00:20:00Z',
      outputs: [{ namespace: 'db', name: 'invoices', facets: { schema: schemaOf('amount') } }],
    });
    await client.emit(complete);
    const version = (await client.getDataset('db', 'invoices')).currentVersion!;
    const runVersion = (await client.getRun(uuid(21))).outputDatasetVersions[0]!.datasetVersionId.version;
    for (const pin of [version, runVersion]) {
      const graph = await graphOf(`${datasetNode('db', 'invoices')}#${pin}`);
      expect(graph.map(node => node.data.dataset)).toEqual(['fees', 'invoices']);
      expect(ids(graph)).toContain(`${field('invoices')}#${version}`);
    }
  });

  it('follows the intermediate version actually consumed, even after that table is rebuilt', async () => {
    await client.emit(event(31, 'balance', 'ledger'));
    const old = (await client.getDataset('db', 'balance')).currentVersion!;
    await client.emit(event(32, 'report', 'balance'));
    const report = (await client.getDataset('db', 'report')).currentVersion!;
    await client.emit(event(33, 'balance', 'corrections'));
    for (const id of [field('report'), `${field('report')}#${report}`]) {
      const graph = await graphOf(id);
      expect(graph.map(node => node.data.dataset)).toEqual(['balance', 'ledger', 'report']);
      expect(graph.find(node => node.data.dataset === 'balance')?.data.datasetVersion).toBe(old);
    }
    expect(ids(await graphOf(field('report'), false, 1))).toEqual([field('balance'), field('report')]);
    expect(ids(await graphOf(field('balance'), true))).toEqual([field('balance'), field('corrections')]);
    await client.emit(event(34, 'report', 'balance'));
    expect(ids(await graphOf(field('balance'), true, 1))).toEqual(['balance', 'corrections', 'report'].map(field));
    expect(ids(await graphOf(field('corrections'), true))).toEqual(['balance', 'corrections', 'report'].map(field));
  });

  it('keeps both branches when a comparison reads two versions of the same field', async () => {
    await client.emit(event(41, 'rate', 'before'));
    const first = (await client.getDataset('db', 'rate')).currentVersion!;
    await client.emit(event(42, 'baseline', 'rate'));
    await client.emit(event(43, 'rate', 'after'));
    const second = (await client.getDataset('db', 'rate')).currentVersion!;
    await client.emit(event(44, 'revised', 'rate'));
    await client.emit(event(45, 'comparison', 'baseline', 'revised'));
    const graph = await graphOf(field('comparison'));
    expect(graph).toHaveLength(7);
    for (const [branch, version, source] of [['baseline', first, 'before'], ['revised', second, 'after']] as const) {
      const id = `${field('rate')}#${version}`;
      expect(graph.find(node => node.id === field(branch))?.inEdges).toEqual([{ origin: field(branch), destination: id }]);
      expect(graph.find(node => node.id === id)?.inEdges).toEqual([{ origin: id, destination: field(source) }]);
    }
  });

  it('treats a stored input without a version as a leaf', async () => {
    await client.emit(event(51, 'legacy', 'earlier'));
    await client.emit(event(52, 'archive', 'legacy'));
    const pin = (await client.getDataset('db', 'archive')).currentVersion!;
    await server.database.query('UPDATE column_lineage SET input_dataset_version_uuid = NULL WHERE output_dataset_version_uuid = $1', [pin]);
    const graph = await graphOf(`${field('archive')}#${pin}`);
    expect(ids(graph)).toEqual([`${field('archive')}#${pin}`, field('legacy')]);
    expect(graph.find(node => node.id === field('legacy'))?.data.datasetVersion).toBeNull();
  });

  it('replaces provisional links on the same version and keeps the latest facet across replays', async () => {
    const provisional = { ...event(61, 'daily', 'estimate'), eventType: 'START' as const };
    const complete = { ...event(61, 'daily', 'settled'), eventTime: '2026-01-02T01:02:00Z' };
    await client.emit(provisional);
    await client.emit(complete);
    const version = (await client.getDataset('db', 'daily')).currentVersion!;
    await client.emit(provisional);
    expect(ids(await graphOf(field('daily')))).toEqual([field('daily'), field('settled')]);
    await client.emit({
      ...complete, eventTime: '2026-01-02T01:03:00Z',
      outputs: [{ namespace: 'db', name: 'daily', facets: { schema: schemaOf('amount'), columnLineage: facet({ fields: {} }) } }],
    });
    await client.emit(complete);
    expect(await client.getDataset('db', 'daily')).toMatchObject({ currentVersion: version, columnLineage: null });
    expect(await graphOf(`${field('daily')}#${version}`)).toEqual([]);
  });
});
