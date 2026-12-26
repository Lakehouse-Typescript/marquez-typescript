import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { MarquezClient } from '../src/index.ts';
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
    expect((await post(runEvent())).status).toBe(201);
  } finally {
    await marquez.close();
  }
});
