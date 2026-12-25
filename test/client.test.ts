import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetFieldNode, datasetNode, jobNode, MarquezClient, MarquezError } from '../src/index.ts';
import type { MarquezErrorCode, RunState } from '../src/index.ts';
import { facet, runEvent, schemaOf, start, uuid } from './support.ts';

let server: Awaited<ReturnType<typeof start>>;
let client: MarquezClient;
beforeAll(async () => {
  server = await start({ tags: [{ name: 'PII', description: 'Personal' }] });
  client = server.client;
});
afterAll(() => server.marquez.close());

const codeOf = (work: Promise<unknown>): Promise<MarquezErrorCode | undefined> =>
  work.then(
    () => undefined,
    (error: unknown) => (error instanceof MarquezError ? error.code : Promise.reject(error)),
  );

describe('MarquezClient', () => {
  it('manages namespaces', async () => {
    const created = await client.createNamespace('s3://bucket', { ownerName: 'ada', description: 'Files' });
    expect(created).toMatchObject({ name: 's3://bucket', ownerName: 'ada', description: 'Files', isHidden: false });
    expect(await client.getNamespace('s3://bucket')).toEqual(created);
    const { items, totalCount } = await client.listNamespaces().page();
    expect(items.map(({ name }) => name)).toContain('s3://bucket');
    expect(totalCount).toBeUndefined();
  });

  it('manages sources, datasets and jobs', async () => {
    await client.createNamespace('shop', { ownerName: 'ada' });
    const source = await client.createSource('shop-db', { type: 'POSTGRESQL', connectionUrl: 'jdbc:postgresql://localhost/shop' });
    expect(await client.getSource('shop-db')).toEqual(source);
    expect((await client.listSources().page()).items).toContainEqual(source);

    const orders = await client.createDataset('shop', 'public.orders', {
      sourceName: 'shop-db',
      fields: [{ name: 'id', type: 'INTEGER' }, { name: 'email', tags: ['PII'] }],
    });
    expect(orders).toMatchObject({ type: 'DB_TABLE', physicalName: 'public.orders', sourceName: 'shop-db' });
    expect(orders.fields[1]).toEqual({ name: 'email', type: null, tags: ['PII'], description: null });
    expect(await client.getDataset('shop', 'public.orders')).toMatchObject({ name: 'public.orders' });
    const versions = await client.listDatasetVersions('shop', 'public.orders').page();
    expect(versions.totalCount).toBe(1);
    expect(await client.getDatasetVersion('shop', 'public.orders', orders.currentVersion!)).toMatchObject({ version: orders.currentVersion });

    expect((await client.tagDataset('shop', 'public.orders', 'GOLD')).tags).toEqual(['GOLD']);
    expect((await client.untagDataset('shop', 'public.orders', 'GOLD')).tags).toEqual([]);
    expect((await client.tagField('shop', 'public.orders', 'id', 'KEY')).fields[0]!.tags).toEqual(['KEY']);
    expect((await client.untagField('shop', 'public.orders', 'id', 'KEY')).fields[0]!.tags).toEqual([]);

    const job = await client.createJob('shop', 'export', { inputs: [{ namespace: 'shop', name: 'public.orders' }], description: 'Daily' });
    expect(job).toMatchObject({ type: 'BATCH', description: 'Daily', inputs: [{ namespace: 'shop', name: 'public.orders' }] });
    expect((await client.tagJob('shop', 'export', 'NIGHTLY')).tags).toEqual(['NIGHTLY']);
    expect((await client.untagJob('shop', 'export', 'NIGHTLY')).tags).toEqual([]);
  });

  it('runs a job', async () => {
    await client.createNamespace('runs', { ownerName: 'ada' });
    await client.createJob('runs', 'load');
    const start = new Date('2026-02-01T10:00:00Z');
    const run = await client.createRun('runs', 'load', { id: uuid(100), args: { day: '1' }, nominalStartTime: start });
    expect(run).toMatchObject({ id: uuid(100), state: 'NEW', args: { day: '1' }, nominalStartTime: '2026-02-01T10:00:00Z' });
    expect(await client.startRun(run.id, start)).toMatchObject({ state: 'RUNNING', startedAt: '2026-02-01T10:00:00Z' });
    expect(await client.completeRun(run.id, '2026-02-01T10:00:05Z')).toMatchObject({ state: 'COMPLETED', durationMs: 5000 });
    const failed = await client.createRun('runs', 'load');
    expect(await client.failRun(failed.id)).toMatchObject({ state: 'FAILED' });
    const aborted = await client.createRun('runs', 'load');
    expect(await client.abortRun(aborted.id)).toMatchObject({ state: 'ABORTED' });
    expect((await client.listRuns('runs', 'load').page()).totalCount).toBe(3);
    expect(await client.getRun(run.id)).toMatchObject({ state: 'COMPLETED' });
    const { items } = await client.listJobVersions('runs', 'load').page();
    expect(items).toHaveLength(1);
    expect(await client.getJobVersion('runs', 'load', items[0]!.version)).toMatchObject({ version: items[0]!.version });
  });

  it('finds jobs by the state of their last run', async () => {
    await client.emit(runEvent({ run: 201, job: 'state.good', type: 'COMPLETE' }));
    await client.emit(runEvent({ run: 202, job: 'state.bad', type: 'FAIL' }));
    const names = async (...lastRunStates: RunState[]) => (await client.listJobs('etl', { lastRunStates }).all()).map(({ name }) => name);
    expect(await names('FAILED')).toEqual(['state.bad']);
    expect((await names('FAILED', 'COMPLETED')).sort()).toEqual(['state.bad', 'state.good']);
    expect(await names('RUNNING')).toEqual([]);
  });

  it('follows lineage', async () => {
    const lineage = facet({ fields: { total: { inputFields: [{ namespace: 'db', name: 'raw', field: 'amount' }] } } });
    await client.emit(runEvent({ run: 1, job: 'import', outputs: { raw: { schema: schemaOf('amount') } } }));
    await client.emit(runEvent({
      run: 2,
      job: 'sum',
      at: '2026-01-01T13:00:00Z',
      runFacets: { spark: facet({ version: '3.5' }) },
      jobFacets: { sql: facet({ query: 'SELECT 1' }) },
      inputs: { raw: { schema: schemaOf('amount') } },
      outputs: { totals: { schema: schemaOf('total'), columnLineage: lineage } },
    }));
    const { graph } = await client.getLineage(datasetNode('db', 'raw'));
    expect(graph.map(({ id }) => id).sort()).toEqual([
      datasetNode('db', 'raw'), datasetNode('db', 'totals'), jobNode('etl', 'import'), jobNode('etl', 'sum'),
    ]);
    const columns = await client.getColumnLineage(datasetFieldNode('db', 'totals', 'total'), { depth: 5 });
    expect(columns.graph.map(({ id }) => id)).toContain(datasetFieldNode('db', 'raw', 'amount'));
    const { runs } = await client.getUpstreamRuns(uuid(2));
    expect(runs.map(({ run }) => run.id)).toEqual([uuid(2), uuid(1)]);
    expect((await client.getRunFacets(uuid(2))).facets).toHaveProperty('spark');
    expect((await client.getRunFacets(uuid(2), 'JOB')).facets).toHaveProperty('sql');
    const later = await client.listEvents({ sortDirection: 'ASC', after: new Date('2026-01-01T12:30:00Z') }).page();
    expect(later.totalCount).toBe(1);
    expect(later.items[0]).toMatchObject({ job: { name: 'sum' } });
  });

  it('searches, counts and answers GraphQL', async () => {
    await client.emit(runEvent({ run: 7, job: 'needle', at: new Date().toISOString() }));
    expect(await client.search('needl', { filter: 'JOB' })).toMatchObject([{ type: 'JOB', name: 'needle', nodeId: 'job:etl:needle' }]);
    expect((await client.getEventStats()).at(-1)!.complete).toBeGreaterThan(0);
    expect(await client.getEventStats({ period: 'WEEK', timezone: 'Europe/Paris' })).toHaveLength(7);
    expect((await client.getGrowthStats('jobs')).at(-1)!.count).toBeGreaterThan(0);
    const { job } = await client.graphql<{ job: { name: string } }>('query ($name: String!) { job(namespace: "etl", name: $name) { name } }', { name: 'needle' });
    expect(job.name).toBe('needle');
    expect(await codeOf(client.graphql('{ nothing }'))).toBe('GRAPHQL_ERROR');
    expect(await codeOf(client.searchJobs('x'))).toBe('UNAVAILABLE');
  });

  it('loads long lists page by page', async () => {
    await client.createNamespace('many', { ownerName: 'ada' });
    for (let i = 0; i < 7; i++) await client.createJob('many', `job-${i}`);
    const names: string[] = [];
    for await (const { name } of client.listJobs('many', { limit: 3 })) names.push(name);
    expect(names.sort()).toEqual(Array.from({ length: 7 }, (_, i) => `job-${i}`));
    expect(await client.listJobs('many', { offset: 5 }).all()).toHaveLength(2);
    expect(await client.listJobs('many', { limit: 2 }).page()).toMatchObject({ totalCount: 7, items: [{}, {}] });
  });

  it('hides what is deleted', async () => {
    await client.createNamespace('gone', { ownerName: 'ada' });
    await client.createSource('gone-db', { type: 'MYSQL', connectionUrl: 'jdbc:mysql://localhost/x' });
    await client.createDataset('gone', 'table', { sourceName: 'gone-db' });
    await client.createJob('gone', 'job');
    await client.deleteDataset('gone', 'table');
    await client.deleteJob('gone', 'job');
    expect(await codeOf(client.getDataset('gone', 'table'))).toBe('NOT_FOUND');
    expect(await codeOf(client.getJob('gone', 'job'))).toBe('NOT_FOUND');
    await client.deleteNamespace('gone');
    expect(await client.getNamespace('gone')).toMatchObject({ isHidden: true });
  });

  it('says why a request failed', async () => {
    const error = await client.createNamespace('x', {} as never).catch((problem: unknown) => problem);
    expect(error).toBeInstanceOf(MarquezError);
    expect(error).toMatchObject({ code: 'INVALID_REQUEST' });
    expect((error as Error).message).toContain('ownerName');
    const answers = (status: number, body: string): MarquezClient => new MarquezClient({ fetch: async () => new Response(body, { status }) });
    expect(await codeOf(answers(502, '<html>').getRun('x'))).toBe('UNAVAILABLE');
    expect(await codeOf(answers(401, '').getRun('x'))).toBe('UNAUTHORIZED');
    expect(await codeOf(answers(500, '{"message":"no"}').getRun('x'))).toBe('SERVER_ERROR');
    expect(await codeOf(answers(200, '<html>').getRun('x'))).toBe('SERVER_ERROR');
    expect(await codeOf(new MarquezClient({ url: 'http://127.0.0.1:1' }).getRun('x'))).toBe('NETWORK_ERROR');
  });

  it('ends requests that take too long or are aborted', async () => {
    const never = (): Promise<Response> => new Promise(() => undefined);
    expect(await codeOf(new MarquezClient({ fetch: never, timeout: 20 }).getRun('x'))).toBe('TIMEOUT');
    const controller = new AbortController();
    const pending = new MarquezClient({ fetch: never }).with({ signal: controller.signal }).getRun('x');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('sends the key and the headers', async () => {
    let seen: Request | undefined;
    const options = { url: 'https://example.com/marquez/', apiKey: 'secret', headers: { 'X-Team': 'data' } };
    await new MarquezClient({ ...options, fetch: async (request) => ((seen = request), Response.json({})) }).getNamespace('a/b');
    expect(seen!.url).toBe('https://example.com/marquez/api/v1/namespaces/a%2Fb');
    expect(seen!.headers.get('Authorization')).toBe('Bearer secret');
    expect(seen!.headers.get('X-Team')).toBe('data');
  });
});
