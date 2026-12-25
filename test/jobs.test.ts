import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { applyRetention, startJobs } from '../src/index.ts';
import { clear, runEvent, schemaOf, start, uuid } from './support.ts';

let server: Awaited<ReturnType<typeof start>>;
beforeAll(async () => {
  server = await start();
});
beforeEach(() => clear(server.database));
afterAll(() => server.marquez.close());

const DAY = 86_400_000;
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY).toISOString();
const count = async (table: string) => Number((await server.database.query(`SELECT count(*) AS n FROM ${table}`)).rows[0]!['n']);

async function fill(): Promise<void> {
  const { client, database } = server;
  await client.emit(runEvent({ run: 1, job: 'old', at: daysAgo(30), inputs: { source: {} }, outputs: { gone: { schema: schemaOf('id') } } }));
  await client.tagJob('etl', 'old', 'LEGACY');
  await client.emit(runEvent({ run: 2, job: 'new', at: daysAgo(1), inputs: { source: {} }, outputs: { kept: { schema: schemaOf('id') } } }));
  // Everything about the first event was written long ago.
  await database.query("UPDATE jobs SET updated_at = now() - interval '30 days' WHERE name = 'old'");
  await database.query("UPDATE runs SET updated_at = now() - interval '30 days' WHERE job_name = 'old'");
  await database.query("UPDATE datasets SET updated_at = now() - interval '30 days' WHERE name = 'gone'");
  await database.query("UPDATE dataset_versions SET created_at = now() - interval '30 days' WHERE run_uuid = $1", [uuid(1)]);
  await database.query("UPDATE job_versions SET updated_at = now() - interval '30 days', created_at = now() - interval '30 days' WHERE job_name = 'old'");
  await database.query("UPDATE lineage_events SET created_at = now() - interval '30 days' WHERE job_name = 'old'");
}

it('deletes old metadata', async () => {
  await fill();
  const planned = await applyRetention(server.database, { dryRun: true });
  expect(await count('jobs')).toBe(2);
  expect(await applyRetention(server.database, { rowsPerBatch: 1 })).toEqual(planned);
  expect(planned).toEqual({ runs: 1, 'job versions': 1, jobs: 1, 'dataset versions': 1, datasets: 1, 'lineage events': 1 });
  const { client } = server;
  expect((await client.listJobs().all()).map(({ name }) => name)).toEqual(['new']);
  expect((await client.listDatasets('db').all()).map(({ name }) => name).sort()).toEqual(['kept', 'source']);
  expect((await client.listEvents().page()).totalCount).toBe(1);
});

it('keeps metadata as long as it is told to', async () => {
  await fill();
  const result = await applyRetention(server.database, { retentionDays: 60 });
  expect(Object.values(result).every((n) => n === 0)).toBe(true);
  expect(await count('jobs')).toBe(2);
});

it('does the regular work until it is stopped', async () => {
  await fill();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], now: Date.now() });
  try {
    await server.client.emit(runEvent({ run: 3, at: daysAgo(0) }));
    const jobs = startJobs(server.database, { retention: { retentionDays: 7 } });
    await vi.advanceTimersByTimeAsync(3_600_000);
    await jobs.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
  expect(await count('lineage_events_by_type_hourly_view')).toBeGreaterThan(0);
  expect(await count("jobs WHERE name = 'old'")).toBe(0);
});
