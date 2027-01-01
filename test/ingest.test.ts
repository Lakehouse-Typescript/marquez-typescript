import { createDatasetEvent, createJobEvent, createRunEvent, HttpTransport, OpenLineageClient } from 'openlineage';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { datasetFieldNode, type MarquezClient } from '../src/index.ts';
import { clear, facet, runEvent, schemaOf, start, uuid } from './support.ts';

let server: Awaited<ReturnType<typeof start>>;
let client: MarquezClient;
beforeAll(async () => {
  server = await start();
  client = server.client;
});
beforeEach(() => clear(server.database));
afterAll(() => server.marquez.close());

describe('runs', () => {
  it('follow their events', async () => {
    await client.emit(runEvent({ type: 'START', at: '2026-01-01T10:00:00Z' }));
    expect(await client.getRun(uuid(1))).toMatchObject({ state: 'RUNNING', startedAt: '2026-01-01T10:00:00Z', endedAt: null });
    await client.emit(runEvent({ type: 'OTHER', at: '2026-01-01T10:00:05Z' }));
    expect(await client.getRun(uuid(1))).toMatchObject({ state: 'RUNNING' });
    await client.emit(runEvent({ type: 'FAIL', at: '2026-01-01T10:00:10Z' }));
    expect(await client.getRun(uuid(1))).toMatchObject({ state: 'FAILED', endedAt: '2026-01-01T10:00:10Z', durationMs: 10_000 });
    expect((await client.getJob('etl', 'load')).latestRun).toMatchObject({ id: uuid(1), state: 'FAILED' });
  });

  it('keep their start when they report that they still run', async () => {
    const at = (time: string) => `2026-01-01T${time}Z`;
    await client.emit(runEvent({ type: 'RUNNING', at: at('10:05:00') }));
    expect(await client.getRun(uuid(1))).toMatchObject({ startedAt: at('10:05:00') });
    await client.emit(runEvent({ type: 'START', at: at('10:00:00') }));
    await client.emit(runEvent({ type: 'RUNNING', at: at('10:10:00') }));
    expect(await client.getRun(uuid(1))).toMatchObject({ startedAt: at('10:00:00') });
  });

  it('are listed with their job, the latest one first', async () => {
    for (let run = 1; run <= 12; run++) await client.emit(runEvent({ run, at: `2026-01-01T12:00:${10 + run}Z` }));
    const latest = Array.from({ length: 10 }, (_, i) => uuid(12 - i));
    const { items } = await client.listJobs('etl').page();
    expect(items.map(({ latestRun, latestRuns }) => [latestRun?.id, latestRuns?.map(({ id }) => id)])).toEqual([[uuid(12), latest]]);
    expect((await client.getJob('etl', items[0]!.name)).latestRuns?.map(({ id }) => id)).toEqual(latest);
  });

  it('collect the facets of all their events', async () => {
    await client.emit(runEvent({ type: 'START', runFacets: { a: facet({ n: 1 }), b: facet({ n: 1 }) } }));
    await client.emit(runEvent({ at: '2026-01-01T12:00:01Z', runFacets: { b: facet({ n: 2 }) } }));
    expect((await client.getRun(uuid(1))).facets).toMatchObject({ a: { n: 1 }, b: { n: 2 } });
  });

  it('have their nominal time', async () => {
    const nominalTime = facet({ nominalStartTime: '2026-01-01T00:00:00Z', nominalEndTime: '2026-01-02T00:00:00Z' });
    await client.emit(runEvent({ runFacets: { nominalTime } }));
    expect(await client.getRun(uuid(1))).toMatchObject({ nominalStartTime: '2026-01-01T00:00:00Z', nominalEndTime: '2026-01-02T00:00:00Z' });
  });

  it('create the job of their parent', async () => {
    const parent = facet({ run: { runId: uuid(9) }, job: { namespace: 'etl', name: 'dag' } });
    await client.emit(runEvent({ job: 'dag.task', runFacets: { parent } }));
    expect(await client.getJob('etl', 'dag.task')).toMatchObject({ name: 'dag.task', simpleName: 'task', parentJobName: 'dag', parentJobUuid: expect.any(String) });
    expect((await client.listRuns('etl', 'dag').page()).items).toMatchObject([{ id: uuid(9) }]);
  });
});

describe('datasets', () => {
  const metadata = (at: string, facets: Partial<ReturnType<typeof documented>>) => createDatasetEvent({
    producer: 'https://example.com', eventTime: at, dataset: { namespace: 'db', name: 'orders', facets },
  });
  const documented = (description: string, ...names: string[]) => ({
    documentation: facet({ description }), schema: schemaOf(...names),
  });

  it('keeps late dataset events in history and publishes newer metadata with the same schema', async () => {
    const current = metadata('2026-01-02T00:00:00Z', documented('Orders', 'id', 'total'));
    await client.emit(current);
    const { currentVersion } = await client.getDataset('db', 'orders');
    const later = metadata('2026-01-04T00:00:00Z', { documentation: facet({ description: 'Paid orders' }) });
    const late = metadata('2026-01-03T00:00:00Z', documented('Delayed', 'id'));
    expect((await server.marquez.ingestBatch([later, late, current])).summary.successful).toBe(3);
    expect(await client.getDataset('db', 'orders')).toMatchObject({
      currentVersion, fields: [{ name: 'id' }, { name: 'total' }], description: 'Paid orders',
      lastModifiedAt: later.eventTime, facets: { documentation: { description: 'Paid orders' } },
    });
    const versions = await client.listDatasetVersions('db', 'orders').all();
    expect(versions.map(({ fields }) => fields.map(({ name }) => name))).toEqual([['id'], ['id', 'total']]);
    await client.emit(metadata('2026-01-05T00:00:00Z', { schema: schemaOf() }));
    expect(await client.getDataset('db', 'orders')).toMatchObject({ fields: [], description: 'Paid orders' });
  });

  it('orders publications per dataset across writers and preserves descriptions on sparse reads', async () => {
    const schema = (description: string) => facet({ fields: [{ name: 'id', type: 'VARCHAR', description }] });
    const latest = runEvent({ job: 'sales', at: '2026-01-03T00:00:00.000002Z', outputs: {
      orders: { schema: schema('Order ID'), documentation: facet({ description: 'Orders' }) },
    } });
    await client.emit(latest);
    const { currentVersion, updatedAt } = await client.getDataset('db', 'orders');
    await client.emit(runEvent({ job: 'archive', run: 2, at: '2026-01-03T00:00:00.000001Z', outputs: {
      orders: { schema: schema('Old ID'), documentation: facet({ description: 'Archive' }) },
      receipts: documented('Receipts', 'qty'),
    } }));
    expect(await client.getDataset('db', 'receipts')).toMatchObject({ description: 'Receipts', fields: [{ name: 'qty' }] });
    expect((await client.listDatasetVersions('db', 'orders').all()).map(v => v.createdByRun?.id)).toEqual([uuid(1), uuid(2)]);
    expect((await client.getDataset('db', 'orders')).updatedAt).toEqual(updatedAt);
    await client.emit(runEvent({ run: 3, job: 'consumer', at: '2026-01-04T00:00:00Z', inputs: { orders: {} } }));
    await client.emit(runEvent({ run: 4, job: 'delayed-reader', at: '2026-01-01T00:00:00Z', inputs: { orders: documented('Old', 'legacy') } }));
    expect(await client.getDataset('db', 'orders')).toMatchObject({
      currentVersion, description: 'Orders', lastModifiedAt: latest.eventTime,
      fields: [{ name: 'id', description: 'Order ID' }], facets: { documentation: { description: 'Orders' } },
    });
    await client.emit(metadata('2026-01-03T01:00:00Z', documented('Updated', 'id', 'price')));
    expect(await client.getDataset('db', 'orders')).toMatchObject({
      fields: [{ name: 'id', description: 'Order ID' }, { name: 'price' }], description: 'Updated',
    });
  });

  it('uses completion time for outputs reported at start and retains later publications on replay', async () => {
    const started = runEvent({ type: 'START', at: '2026-01-01T00:00:00Z', outputs: { orders: { schema: schemaOf('id') } } });
    const completed = runEvent({ at: '2026-01-03T00:00:00Z' });
    await client.emit(started);
    await client.emit(completed);
    await client.emit(metadata('2026-01-02T00:00:00Z', documented('Older', 'old')));
    expect(await client.getDataset('db', 'orders')).toMatchObject({ fields: [{ name: 'id' }], lastModifiedAt: completed.eventTime });
    await client.emit(metadata('2026-01-04T00:00:00Z', documented('Newer', 'new')));
    await client.emit(completed);
    expect(await client.getDataset('db', 'orders')).toMatchObject({ fields: [{ name: 'new' }], description: 'Newer' });
  });

  it('keeps the producer when its read of the same table arrives after completion', async () => {
    const orders = documented('Orders', 'id');
    await client.emit(runEvent({ at: '2026-01-02T00:00:00Z', outputs: { orders } }));
    await client.emit(runEvent({ at: '2026-01-01T00:00:00Z', type: 'START', inputs: { orders } }));
    expect(await client.listDatasetVersions('db', 'orders').all()).toMatchObject([{ createdByRun: { id: uuid(1) } }]);
  });

  it('fills in the first publication when a downstream read arrives first', async () => {
    await client.emit(runEvent({ job: 'read', run: 2, at: '2026-01-02T00:00:00Z', inputs: { orders: {} } }));
    await client.emit(runEvent({ at: '2026-01-01T00:00:00Z', outputs: { orders: documented('Orders', 'id') } }));
    expect(await client.getDataset('db', 'orders')).toMatchObject({
      description: 'Orders', fields: [{ name: 'id' }], lastModifiedAt: '2026-01-01T00:00:00Z',
    });
  });

  it('keeps a manual update through delayed completions and accepts the next publication', async () => {
    await client.emit(runEvent({ at: '2000-01-01T00:00:00Z', outputs: { orders: documented('Old', 'old') } }));
    const manual = await client.createDataset('db', 'orders', {
      sourceName: 'default', description: 'Manual', fields: [{ name: 'manual', type: 'VARCHAR' }],
    });
    expect(manual.lastModifiedAt).toEqual(manual.updatedAt);
    await client.completeRun(uuid(1), '2001-01-01T00:00:00Z');
    await client.emit(metadata('2002-01-01T00:00:00Z', documented('Delayed', 'delayed')));
    expect(await client.getDataset('db', 'orders')).toMatchObject({
      currentVersion: manual.currentVersion, lastModifiedAt: manual.updatedAt, description: 'Manual', fields: manual.fields,
    });
    const later = new Date(Date.parse(manual.updatedAt) + 60_000).toISOString();
    await client.emit(metadata(later, documented('Next', 'next')));
    expect(await client.getDataset('db', 'orders')).toMatchObject({ description: 'Next', fields: [{ name: 'next' }] });
  });

  it('carries a schema from the same run into a sparse completion and recognizes existing publications', async () => {
    await client.emit(metadata('2026-01-01T00:00:00Z', documented('Orders', 'id')));
    await client.emit(runEvent({ type: 'START', at: '2026-01-02T00:00:00Z', outputs: { orders: { schema: schemaOf('id', 'total') } } }));
    await client.emit(runEvent({ at: '2026-01-04T01:00:00+01:00', outputs: { orders: {} } }));
    const current = await client.getDataset('db', 'orders');
    expect(current).toMatchObject({
      fields: [{ name: 'id' }, { name: 'total' }], description: 'Orders', lastModifiedAt: '2026-01-04T00:00:00Z',
    });
    // Existing installations have the publication time on the producing run.
    await server.database.query('UPDATE datasets SET last_modified_at = NULL');
    await client.emit(metadata('2026-01-03T00:00:00Z', documented('Old', 'old')));
    expect(await client.getDataset('db', 'orders')).toMatchObject({
      currentVersion: current.currentVersion, fields: current.fields, description: current.description,
    });
  });

  it('get a version for every run that writes them', async () => {
    await client.emit(runEvent({ run: 1, outputs: { orders: { schema: schemaOf('id') } } }));
    await client.emit(runEvent({ run: 2, at: '2026-01-01T13:00:00Z', outputs: { orders: { schema: schemaOf('id', 'total') } } }));
    const versions = await client.listDatasetVersions('db', 'orders').all();
    expect(versions.map(({ fields }) => fields.map(({ name }) => name))).toEqual([['id', 'total'], ['id']]);
    expect(versions[0]!.createdByRun).toMatchObject({ id: uuid(2) });
    expect(await client.getDataset('db', 'orders')).toMatchObject({ currentVersion: versions[0]!.version, fields: [{ name: 'id' }, { name: 'total' }] });
  });

  it('can have several names', async () => {
    const symlinks = facet({ identifiers: [{ namespace: 'hive', name: 'shop.orders', type: 'TABLE' }] });
    await client.emit(runEvent({ outputs: { 's3/orders': { schema: schemaOf('id'), symlinks } } }));
    const orders = await client.getDataset('db', 's3/orders');
    expect(orders.fields).toHaveLength(1);
    expect(await client.getDataset('hive', 'shop.orders')).toMatchObject({ currentVersion: orders.currentVersion, fields: orders.fields });
  });

  it('have their description, source and lifecycle', async () => {
    await client.emit(runEvent({
      outputs: {
        old: {
          documentation: facet({ description: 'All orders' }),
          dataSource: facet({ name: 'warehouse', uri: 'postgres://host:5432/db' }),
          lifecycleStateChange: facet({ lifecycleStateChange: 'TRUNCATE' }),
        },
      },
    }));
    expect(await client.getDataset('db', 'old')).toMatchObject({ description: 'All orders', sourceName: 'warehouse', lastLifecycleState: 'TRUNCATE' });
    expect(await client.getSource('warehouse')).toMatchObject({ type: 'POSTGRESQL', connectionUrl: 'postgres://host:5432/db' });
  });

  it('are described without a run', async () => {
    const base = { eventTime: '2026-01-01T12:00:00Z', producer: 'https://p', schemaURL: 'https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/DatasetEvent' };
    await client.emit({ ...base, dataset: { namespace: 'db', name: 'static', facets: { schema: schemaOf('id'), documentation: facet({ description: 'Fixed' }) } } });
    expect(await client.getDataset('db', 'static')).toMatchObject({ description: 'Fixed', fields: [{ name: 'id' }] });
    await client.emit({ ...base, schemaURL: base.schemaURL.replace('Dataset', 'Job'), job: { namespace: 'etl', name: 'planned' }, inputs: [{ namespace: 'db', name: 'static' }], outputs: [] });
    expect(await client.getJob('etl', 'planned')).toMatchObject({ inputs: [{ namespace: 'db', name: 'static' }], latestRun: null });
  });
});

describe('jobs', () => {
  it('get a version when their inputs, outputs or code change', async () => {
    const sourceCodeLocation = facet({ type: 'git', url: 'https://github.com/shop/etl' });
    await client.emit(runEvent({ run: 1, jobFacets: { sourceCodeLocation }, inputs: { a: {} }, outputs: { b: {} } }));
    await client.emit(runEvent({ run: 2, at: '2026-01-01T13:00:00Z', jobFacets: { sourceCodeLocation }, inputs: { a: {} }, outputs: { b: {} } }));
    expect(await client.listJobVersions('etl', 'load').all()).toHaveLength(1);
    await client.emit(runEvent({ run: 3, at: '2026-01-01T14:00:00Z', jobFacets: { sourceCodeLocation }, inputs: { a: {}, c: {} }, outputs: { b: {} } }));
    expect(await client.listJobVersions('etl', 'load').all()).toHaveLength(2);
    expect(await client.getJob('etl', 'load')).toMatchObject({ location: 'https://github.com/shop/etl', inputs: [{ name: 'a' }, { name: 'c' }], outputs: [{ name: 'b' }] });
  });

  it('that stream have a version before they end', async () => {
    const jobType = facet({ processingType: 'STREAMING', integration: 'FLINK', jobType: 'JOB' });
    await client.emit(runEvent({ type: 'START', jobFacets: { jobType }, inputs: { topic: {} }, outputs: { sink: {} } }));
    expect(await client.getJob('etl', 'load')).toMatchObject({ type: 'STREAM', inputs: [{ name: 'topic' }], outputs: [{ name: 'sink' }] });
  });
});

it('stores events that arrive at the same time', async () => {
  const events = Array.from({ length: 24 }, (_, i) => runEvent({
    run: i, job: `job-${i % 3}`, at: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(), inputs: { [`t${i % 4}`]: {} }, outputs: { [`t${(i + 1) % 4}`]: { schema: schemaOf('x') } },
  }));
  await Promise.all(events.map((event) => client.emit(event)));
  expect((await client.listEvents().page()).totalCount).toBe(24);
  const counts = await Promise.all([0, 1, 2].map(async (i) => (await client.listRuns('etl', `job-${i}`).page()).totalCount));
  expect(counts).toEqual([8, 8, 8]);
});

it('accepts events in-process', async () => {
  await server.marquez.ingest(runEvent({ outputs: { direct: {} } }));
  expect(await client.getDataset('db', 'direct')).toMatchObject({ name: 'direct' });
});

describe('OpenLineage batches', () => {
  it('keeps the newest statistics per dataset and direction when a start is replayed', async () => {
    const report = (type: 'START' | 'COMPLETE', count: number) => createRunEvent({
      producer: 'https://example.com',
      eventTime: type === 'START' ? '2026-04-30T10:00:00.000001Z' : '2026-04-30T10:00:00.000002Z',
      eventType: type, run: { runId: uuid(1) }, job: { namespace: 'etl', name: 'settle' },
      inputs: [{ namespace: 'db', name: 'payments', inputFacets: { inputStatistics: facet({ rowCount: count }) } }],
      outputs: ['receipts', 'summary'].map((name, index) => ({
        namespace: 'db', name, facets: { version: facet({ datasetVersion: '9007199254740995' }) },
        outputFacets: {
          outputStatistics: facet({ rowCount: count + index }),
          ...(type === 'START' ? { source: facet({ name }) } : {}),
        },
      })),
    });
    const first = report('START', 0);
    const result = await server.marquez.ingestBatch([first, report('COMPLETE', 3), first]);
    expect(result.summary.successful).toBe(3);
    const expected = {
      inputDatasetVersions: [{ facets: { inputStatistics: { rowCount: 3 } } }],
      outputDatasetVersions: [
        { facets: { outputStatistics: { rowCount: 3 }, source: { name: 'receipts' } } },
        { facets: { outputStatistics: { rowCount: 4 }, source: { name: 'summary' } } },
      ],
    };
    expect(await client.getRun(uuid(1))).toMatchObject(expected);
    expect((await client.listRuns('etl', 'settle').page()).items[0]).toMatchObject(expected);
    expect((await client.getJob('etl', 'settle')).latestRun).toMatchObject(expected);
    expect((await client.getDataset('db', 'receipts')).facets.version).toMatchObject({ datasetVersion: '9007199254740995' });
    await client.emit(report('COMPLETE', 5));
    expect((await client.getRun(uuid(1))).outputDatasetVersions[0]!.facets).toMatchObject({ outputStatistics: { rowCount: 5 } });
  });

  it('receives a mixed batch from the OpenLineage SDK and counts only runs in the run listing', async () => {
    const transport = new HttpTransport({
      url: 'http://marquez.test',
      fetch: (url, init) => server.marquez.fetch(new Request(url, init)),
    });
    const sdk = new OpenLineageClient({ transport });
    const base = { producer: 'https://example.com', eventTime: '2026-01-01T10:00:00Z' };
    const dataset = { namespace: 'db', name: 'orders' };
    const job = { namespace: 'etl', name: 'load' };
    const run = { runId: uuid(1) };
    const report = await sdk.emitBatch([
      createDatasetEvent({ ...base, dataset }),
      createJobEvent({ ...base, job, inputs: [dataset] }),
      createRunEvent({ ...base, job, run, eventType: 'START' }),
      createRunEvent({ ...base, job, run, eventType: 'COMPLETE', eventTime: '2026-01-01T10:00:05Z' }),
    ]);
    expect(report).toEqual({
      status: 'success', summary: { received: 4, successful: 4, failed: 0, retriable: 0, non_retriable: 0 }, failed_events: [],
    });
    expect(await client.getRun(run.runId)).toMatchObject({ state: 'COMPLETED', durationMs: 5000 });
    expect(await client.getDataset('db', 'orders')).toMatchObject({ name: 'orders' });
    expect(await client.listEvents({ limit: 0 }).page()).toEqual({ items: [], totalCount: 2 });
    expect(await client.listEvents({ limit: 1, sortDirection: 'ASC' }).all()).toMatchObject([{ eventType: 'START' }, { eventType: 'COMPLETE' }]);
    expect(server.marquez.metrics.toText()).toContain('marquez_http_request_duration_seconds_count{method="POST",path="/api/v1/lineage/batch",status="200"} 1');
  });

  it('reports each rejected event by its original index and accepts the ones after it', async () => {
    const response = await server.marquez.fetch(new Request('http://marquez.test/api/v1/lineage/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([runEvent({ type: 'START' }), null, { ...runEvent(), eventTime: 'today' }, runEvent({ at: '2026-01-01T12:00:05Z' })]),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'partial_success', summary: { received: 4, successful: 2, failed: 2, retriable: 0, non_retriable: 2 },
      failed_events: [
        { index: 1, reason: expect.stringContaining('null'), retriable: false },
        { index: 2, reason: expect.stringContaining('eventTime'), retriable: false },
      ],
    });
    expect(await client.getRun(uuid(1))).toMatchObject({ state: 'COMPLETED', durationMs: 5000 });
    expect((await client.listEvents().page()).totalCount).toBe(2);
  });

  it('classifies storage errors and continues processing without disclosing database messages', async () => {
    const transaction = vi.spyOn(server.database, 'transaction')
      .mockRejectedValueOnce(new Error('internal connection details'))
      .mockRejectedValueOnce(Object.assign(new Error('internal data details'), { code: '22001' }));
    try {
      expect(await client.emitBatch([runEvent(), runEvent({ run: 2 }), runEvent({ run: 3 })])).toEqual({
        status: 'partial_success', summary: { received: 3, successful: 1, failed: 2, retriable: 1, non_retriable: 1 },
        failed_events: [
          { index: 0, reason: 'Server error', retriable: true },
          { index: 1, reason: 'Invalid event data', retriable: false },
        ],
      });
      expect(await client.getRun(uuid(3))).toMatchObject({ state: 'COMPLETED' });
    } finally {
      transaction.mockRestore();
    }
  });

  it('backfills a failed start on retry while keeping the completion and the independent event log', async () => {
    const start = runEvent({ type: 'START', at: '2026-01-01T12:00:00Z', runFacets: { origin: facet({ source: 'orders' }) } });
    const end = '2026-01-01T12:00:05Z';
    const complete = runEvent({ at: end, outputs: { sales: {} } });
    const transaction = vi.spyOn(server.database, 'transaction').mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: '57014' }));
    try {
      expect(await client.emitBatch([start, complete])).toMatchObject({
        status: 'partial_success', failed_events: [{ index: 0, retriable: true }],
      });
    } finally {
      transaction.mockRestore();
    }
    expect((await client.listEvents().page()).totalCount).toBe(2);
    expect(await client.getRun(uuid(1))).toMatchObject({ state: 'COMPLETED', startedAt: null });
    expect((await client.emitBatch([start]))?.status).toBe('success');
    expect(await client.getRun(uuid(1))).toMatchObject({
      state: 'COMPLETED', updatedAt: end, startedAt: start.eventTime, endedAt: end, durationMs: 5000,
      facets: { origin: { source: 'orders' } },
    });
    expect(await client.getJob('etl', 'load')).toMatchObject({ latestRun: { state: 'COMPLETED' }, outputs: [{ name: 'sales' }] });
    expect((await client.listEvents().page()).totalCount).toBe(3);
  });

  it('keeps terminal states ahead of tied progress and accepts later transitions', async () => {
    const end = '2026-01-01T12:00:05Z';
    for (const type of ['COMPLETE', 'FAIL', 'ABORT'] as const) {
      const run = { COMPLETE: 1, FAIL: 2, ABORT: 3 }[type];
      const state = { COMPLETE: 'COMPLETED', FAIL: 'FAILED', ABORT: 'ABORTED' }[type];
      const event = runEvent({ type, run, at: end });
      const report = await server.marquez.ingestBatch([
        { ...event, eventType: 'RUNNING' }, event, { ...event, eventType: 'START' },
        { ...event, eventType: 'OTHER' }, runEvent({ run, type: 'FAIL', at: '2026-01-01T12:00:03Z' }),
      ]);
      expect(report.status).toBe('success');
      expect(await client.getRun(uuid(run))).toMatchObject({ state, endedAt: end, updatedAt: end });
      await client.emit(runEvent({ run, type: 'RUNNING', at: '2026-01-01T12:00:06Z' }));
      expect(await client.getRun(uuid(run))).toMatchObject({ state: 'RUNNING', updatedAt: '2026-01-01T12:00:06Z' });
    }
  });

  it('keeps job listings and state filters on the newest run after an older run is replayed', async () => {
    const batch = [
      runEvent({ run: 1, type: 'START', at: '2026-01-01T12:00:00Z' }),
      runEvent({ run: 1, at: '2026-01-01T12:00:05Z', outputs: { orders: { schema: schemaOf('id') } } }),
    ];
    await client.emitBatch(batch);
    const jobFacets = { documentation: facet({ description: 'Daily orders' }) };
    await client.emit(runEvent({ run: 2, type: 'START', at: '2026-01-01T12:00:10Z', jobFacets }));
    expect((await client.emitBatch(batch))?.summary.successful).toBe(2);
    const latest = { id: uuid(2), state: 'RUNNING' };
    expect(await client.getJob('etl', 'load')).toMatchObject({ latestRun: latest, description: 'Daily orders' });
    expect(await client.listJobs('etl', { lastRunStates: ['RUNNING'] }).all()).toMatchObject([{ latestRun: latest }]);
    expect(await client.listJobs('etl', { lastRunStates: ['COMPLETED'] }).all()).toEqual([]);
    const outputs = { orders: { schema: schemaOf('id', 'amount'), documentation: facet({ description: 'Paid orders' }) } };
    await client.emit(runEvent({ run: 2, at: '2026-01-01T12:00:15Z', jobFacets, inputs: { payments: {} }, outputs }));
    const { currentVersion } = await client.getJob('etl', 'load');
    const orders = await client.getDataset('db', 'orders');
    expect((await client.emitBatch(batch))?.summary.successful).toBe(2);
    expect(await client.getJob('etl', 'load')).toMatchObject({
      currentVersion, latestRun: { id: uuid(2) }, inputs: [{ name: 'payments' }], description: 'Daily orders',
    });
    expect(await client.getDataset('db', 'orders')).toMatchObject({
      currentVersion: orders.currentVersion, description: 'Paid orders', fields: [{ name: 'id' }, { name: 'amount' }],
    });
    expect((await client.listEvents().page()).totalCount).toBe(8);
  });

  it('keeps version history for a late first delivery and orders runs sharing the same job version', async () => {
    const newest = runEvent({ run: 3, at: '2026-01-01T12:00:10Z', outputs: { current: {} } });
    const earlier = runEvent({ run: 2, at: '2026-01-01T12:00:05Z', outputs: { current: {} } });
    const oldest = runEvent({ run: 1, at: '2026-01-01T12:00:01Z', outputs: { legacy: {} } });
    expect((await client.emitBatch([newest, earlier, oldest]))?.summary.successful).toBe(3);
    const historical = (await client.getRun(uuid(1))).jobVersion!;
    expect(await client.getJobVersion('etl', 'load', historical.version)).toMatchObject({
      latestRun: { id: uuid(1) }, outputs: [{ name: 'legacy' }],
    });
    const current = (await client.getRun(uuid(3))).jobVersion!;
    expect((await client.getRun(uuid(2))).jobVersion).toEqual(current);
    expect((await client.getJobVersion('etl', 'load', current.version)).latestRun?.id).toBe(uuid(3));
    expect(await client.getJob('etl', 'load')).toMatchObject({ outputs: [{ name: 'current' }], latestRun: { id: uuid(3) } });
    await client.emit({ ...oldest, eventTime: '2026-01-01T12:00:20Z' });
    expect(await client.getJob('etl', 'load')).toMatchObject({ outputs: [{ name: 'legacy' }], latestRun: { id: uuid(1) } });
  });

  it('acknowledges empty batches and supports HTTP 204 from another collector', async () => {
    expect(await client.emitBatch([])).toEqual({
      status: 'success', summary: { received: 0, successful: 0, failed: 0, retriable: 0, non_retriable: 0 }, failed_events: [],
    });
    expect(await client.with({ fetch: async () => new Response(null, { status: 204 }) }).emitBatch([runEvent()])).toBeUndefined();
  });
});

it('checks run identity and event type before storing events in strict mode', async () => {
  const { marquez } = await start({ strictRunEvents: true });
  try {
    const post = (body: unknown) => marquez.fetch(new Request('http://marquez.test/api/v1/lineage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    for (const invalid of [
      { ...runEvent(), eventType: 'EXPLODE' },
      { ...runEvent(), run: { runId: 'external' } },
    ]) {
      expect((await post(invalid)).status).toBe(422);
      await expect(marquez.ingest(invalid as ReturnType<typeof runEvent>)).rejects.toThrow(/eventType|runId/);
    }
    const invalid = { ...runEvent(), run: { runId: 'external' } };
    const result = await marquez.ingestBatch([invalid]);
    expect(result).toMatchObject({
      status: 'partial_success', summary: { received: 1, successful: 0, failed: 1, non_retriable: 1 },
      failed_events: [{ index: 0, reason: expect.stringContaining('runId'), retriable: false }],
    });
    expect((await marquez.database.query('SELECT * FROM lineage_events')).rowCount).toBe(0);
    expect((await post(runEvent())).status).toBe(201);
  } finally {
    await marquez.close();
  }
});

describe('versioned inputs', () => {
  const snapshot = (id: string, extra: string) => ({ version: facet({ datasetVersion: id }), schema: schemaOf('id', extra) });

  it('binds a replay to the selected version and keeps the published fields intact', async () => {
    const older = snapshot('9007199254740992', 'before');
    const current = snapshot('9007199254740993', 'after');
    await client.emit(runEvent({ run: 1, outputs: { trips: older } }));
    const first = await client.getDataset('db', 'trips');
    const version = (await client.getRun(uuid(1))).outputDatasetVersions[0]!.datasetVersionId;
    await client.emit(runEvent({ run: 2, at: '2026-01-01T12:01:00Z', outputs: { trips: current } }));
    const latest = await client.getDataset('db', 'trips');
    const report = runEvent({
      job: 'report', run: 3, at: '2026-01-01T12:02:00Z',
      inputs: { trips: { ...older, inputStatistics: facet({ rowCount: 11 }) }, cities: { schema: schemaOf('name') } },
      outputs: {
        counts: {
          schema: schemaOf('total'),
          columnLineage: facet({ fields: { total: { inputFields: [{ namespace: 'db', name: 'trips', field: 'before' }] } } }),
        },
      },
    });
    await client.emit(report);
    await client.emit(report);
    expect((await client.getRun(uuid(3))).inputDatasetVersions).toMatchObject([
      { datasetVersionId: { name: 'cities' } },
      { datasetVersionId: version, facets: { inputStatistics: { rowCount: 11 } } },
    ]);
    expect(await client.getDataset('db', 'trips')).toMatchObject({
      currentVersion: latest.currentVersion, fields: latest.fields, facets: { version: current.version },
    });
    const counts = await client.getDataset('db', 'counts');
    const graph = await client.getColumnLineage(datasetFieldNode('db', 'counts', 'total') + '#' + counts.currentVersion);
    expect(graph.graph.map(node => node.id)).toContain(datasetFieldNode('db', 'trips', 'before') + '#' + first.currentVersion);
  });

  it('keeps unseen versions separate and retries bound when a producer arrives later', async () => {
    const current = snapshot('latest', 'today');
    await client.emit(runEvent({ run: 1, outputs: { trips: current } }));
    const latest = await client.getDataset('db', 'trips');
    const read = (run: number, id: string) => runEvent({
      run, job: 'read', at: '2026-01-01T12:01:00Z', inputs: { trips: snapshot(id, 'earlier') },
    });
    const id = 'old,{"tag"}';
    await client.emit(read(2, id));
    await client.emit(read(3, 'other'));
    const binding = async (run: number) => (await client.getRun(uuid(run))).inputDatasetVersions.map(v => v.datasetVersionId.version);
    const first = await binding(2);
    expect(first).toHaveLength(1);
    expect(await binding(3)).not.toEqual(first);
    expect(first).not.toContain((await client.getRun(uuid(1))).outputDatasetVersions[0]!.datasetVersionId.version);
    expect(await client.getDataset('db', 'trips')).toMatchObject({
      currentVersion: latest.currentVersion, fields: latest.fields, facets: { version: current.version },
    });
    await client.emit(runEvent({ run: 4, at: '2026-01-01T12:02:00Z', outputs: { trips: snapshot(id, 'earlier') } }));
    await client.emit(read(2, id));
    expect(await binding(2)).toEqual(first);
    await client.emit(read(5, id));
    expect(await binding(5)).toEqual([(await client.getRun(uuid(4))).outputDatasetVersions[0]!.datasetVersionId.version]);
  });
});

it('reports persisted runs once across duplicate events and fresh servers', async () => {
  const { Marquez } = await import('../src/index.ts');
  for (let run = 1; run <= 100; run++) {
    await client.emit(runEvent({ run, job: 'job' + run, type: run <= 80 ? 'COMPLETE' : run <= 90 ? 'FAIL' : 'START',
      outputs: { orders: {} } }));
  }
  await client.emit(runEvent({ run: 1, job: 'job1', outputs: { orders: {} } }));
  const fresh = await Marquez.create({ database: server.database });
  for (const handler of [server.marquez.fetch, fresh.admin]) {
    const text = await (await handler(new Request('http://localhost/metrics'))).text();
    expect(text).toContain('marquez_job_runs_completed 80\n');
    expect(text).toContain('marquez_job_runs_failed 10\n');
    expect(text).toContain('marquez_job_runs_active 10\n');
    const result = await server.database.query('SELECT count(*) AS n FROM namespaces WHERE is_hidden IS FALSE');
    expect(text).toContain('marquez_namespace_total ' + result.rows[0]!.n + '\n');
    expect(text).toMatch(/marquez_job_total\{namespace_name="etl",job_type="[^"]+"\} 100\n/);
    expect(text).toMatch(/marquez_dataset_total\{namespace_name="db",dataset_type="[^"]+"\} 1\n/);
  }
}, 30000);
