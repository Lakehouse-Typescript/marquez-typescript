import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrate } from '../src/db/migrate.ts';
import { PostgresDatabase } from '../src/db/postgres.ts';
import type { PostgresOptions } from '../src/db/postgres.ts';
import { Marquez, MarquezClient } from '../src/index.ts';
import { facet, runEvent, schemaOf, uuid } from './support.ts';

/** For example `postgres://marquez:marquez@localhost:5432/postgres`. The tests make a database of their own there. */
const url = process.env['MARQUEZ_TEST_POSTGRES'];
const NAME = 'marquez_typescript_test';

describe.skipIf(url === undefined)('PostgreSQL', () => {
  let options: PostgresOptions;
  let admin: PostgresDatabase;
  let database: PostgresDatabase;
  beforeAll(async () => {
    admin = new PostgresDatabase({ url: url! });
    await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${NAME}`);
    options = { url: url!, database: NAME };
    database = new PostgresDatabase({ ...options, max: 4, acquireTimeoutMs: 5000 });
  });
  afterAll(async () => {
    await database.close();
    await admin.query(`DROP DATABASE ${NAME} WITH (FORCE)`);
    await admin.close();
  });

  const pid = async (db: Pick<PostgresDatabase, 'query'>) => (await db.query('SELECT pg_backend_pid() AS pid')).rows[0]!['pid']!;
  const kill = (id: string) => admin.query('SELECT pg_terminate_backend($1::int)', [id]);

  it('stores events of many writers at the same time', async () => {
    const marquez = await Marquez.create({ database });
    const client = new MarquezClient({ fetch: marquez.fetch });
    const outputs = { one: { schema: schemaOf('a', 'b') }, two: { schema: schemaOf('a') } };
    const at = (run: number) => new Date(Date.UTC(2026, 0, 1) + run * 1000).toISOString();
    await Promise.all(Array.from({ length: 60 }, (_, i) => client.emit(runEvent({ run: i + 1, job: `job ${i % 3}`, at: at(i), inputs: { source: {} }, outputs }))));
    expect((await client.listEvents().page()).totalCount).toBe(60);
    expect((await client.listJobs('etl').page()).totalCount).toBe(3);
    expect((await client.listDatasets('db').page()).totalCount).toBe(3);
    expect(await client.getRun(uuid(60))).toMatchObject({ state: 'COMPLETED' });
    expect(database.stats).toMatchObject({ waiting: 0 });
  });

  it('publishes the newest schema when producers race to create and update a dataset', async () => {
    const client = new MarquezClient({ fetch: (await Marquez.create({ database })).fetch });
    const events = [9, 1, 6, 3, 12, 11, 7, 2, 5, 4, 10, 8].map(n => runEvent({
      at: new Date(Date.UTC(2026, 0, n)).toISOString(), job: `writer-${n}`, run: 200 + n,
      outputs: { shared: { schema: schemaOf(`column_${n}`), documentation: facet({ description: `v${n}` }) } },
    }));
    await Promise.all(events.map(event => client.emit(event)));
    expect(await client.getDataset('db', 'shared')).toMatchObject({
      fields: [{ name: 'column_12' }], description: 'v12', lastModifiedAt: '2026-01-12T00:00:00Z',
    });
    expect((await client.listDatasetVersions('db', 'shared').page()).totalCount).toBe(events.length);
  });

  it('undoes a transaction that fails', async () => {
    await database.query('CREATE TABLE things (id INT PRIMARY KEY)');
    await expect(database.transaction(async (tx) => {
      await tx.query('INSERT INTO things VALUES (1)');
      throw new Error('stop');
    })).rejects.toThrow('stop');
    await expect(database.transaction((tx) => tx.query('INSERT INTO things VALUES (1), (1)'))).rejects.toMatchObject({ code: '23505' });
    expect((await database.query('SELECT * FROM things')).rows).toEqual([]);
  });

  it('keeps the latest transition while a delayed batch fills in the start time', async () => {
    const app = await Marquez.create({ database });
    const client = new MarquezClient({ fetch: app.fetch });
    const run = 101;
    const end = '2026-01-01T12:00:04Z';
    const complete = runEvent({ run, at: end, job: 'replay' });
    expect((await client.emitBatch([
      complete,
      { ...complete, eventType: 'RUNNING' },
      { ...complete, eventType: 'FAIL', eventTime: '2026-01-01T12:00:03Z' },
      { ...complete, eventType: 'START', eventTime: '2026-01-01T12:00:01Z' },
    ]))?.summary.successful).toBe(4);
    expect(await client.getRun(uuid(run))).toMatchObject({ state: 'COMPLETED', updatedAt: end, endedAt: end, durationMs: 3000 });
    expect((await client.getJob('etl', 'replay')).latestRun).toMatchObject({ id: uuid(run), state: 'COMPLETED' });
    expect((await database.query('SELECT * FROM run_states WHERE run_uuid = $1', [uuid(run)])).rowCount).toBe(4);
    const next = runEvent({ run: 102, job: 'replay', type: 'START', at: '2026-01-01T12:00:08Z' });
    expect((await client.emitBatch([next, complete]))?.summary.successful).toBe(2);
    const running = await client.listJobs('etl', { lastRunStates: ['RUNNING'] }).all();
    expect(running.find(({ name }) => name === 'replay')?.latestRun?.id).toBe(uuid(102));
  });

  it('goes on when connections are lost', async () => {
    const idle = await pid(database);
    await kill(idle);
    await expect.poll(() => database.query('SELECT 1 AS one').then(({ rows }) => rows, () => 0)).toEqual([{ one: '1' }]);

    const lost = database.transaction(async (tx) => {
      await kill(await pid(tx));
      return tx.query('SELECT 1');
    });
    await expect(lost).rejects.toThrow();
    expect(await Promise.all(Array.from({ length: 20 }, () => pid(database)))).toHaveLength(20);
    expect(database.stats.open).toBeLessThanOrEqual(4);
  });

  it('plans a statement again when its table changes', async () => {
    const small = new PostgresDatabase({ ...options, max: 1 });
    for (let i = 0; i < 5; i++) await small.query('SELECT * FROM things');
    await small.query('ALTER TABLE things ADD COLUMN name TEXT');
    await small.query("INSERT INTO things VALUES (1, 'x')");
    expect((await small.query('SELECT * FROM things')).rows).toEqual([{ id: '1', name: 'x' }]);
    await small.close();
  });

  it('waits for a free connection, but not forever', async () => {
    const small = new PostgresDatabase({ ...options, max: 1, acquireTimeoutMs: 50 });
    let done = (): void => undefined;
    const held = small.session(() => new Promise<void>((resolve) => (done = resolve)));
    await expect(small.query('SELECT 1')).rejects.toThrow('No database connection became free within 50 ms');
    const next = small.query('SELECT 1 AS one');
    await expect.poll(() => small.stats.waiting).toBe(1);
    done();
    await held;
    expect((await next).rows).toEqual([{ one: '1' }]);
    await small.close();
    await expect(small.query('SELECT 1')).rejects.toThrow('The database is closed');
  });

  it('closes after its work is done', async () => {
    const small = new PostgresDatabase({ ...options, max: 1 });
    const slow = small.query('SELECT 1 AS one FROM pg_sleep(0.1)');
    await expect.poll(() => small.stats.open).toBe(1);
    await small.close();
    expect((await slow).rows).toEqual([{ one: '1' }]);
    const wrong = new PostgresDatabase({ ...options, password: 'wrong', user: 'nobody' });
    const failed = expect(wrong.query('SELECT 1')).rejects.toThrow();
    await wrong.close();
    await failed;
  });

  it('sets up and starts servers without a lock that belongs to a connection', async () => {
    const schema = 'at_once';
    await database.query(`CREATE SCHEMA ${schema}`);
    const setups = [1, 2, 3].map(() => new PostgresDatabase({ ...options, schema, preparedStatements: false }));
    const applied = await Promise.all(setups.map((db) => migrate(db)));
    expect(applied.filter((steps) => steps.length > 0)).toHaveLength(1);
    const locks = await database.query("SELECT 1 FROM pg_locks l INNER JOIN pg_database d ON d.oid = l.database WHERE locktype = 'advisory' AND datname = $1", [NAME]);
    expect(locks.rows).toEqual([]);
    expect(await migrate(setups[0]!)).toEqual([]);
    await Promise.all(setups.map((db) => db.close()));
  });

  it('runs queries without compiling them, except behind a pooler', async () => {
    const jit = async (db: PostgresDatabase) => (await db.query('SHOW jit')).rows[0]!['jit'];
    const pooled = new PostgresDatabase({ ...options, preparedStatements: false });
    const usual = (await admin.query("SELECT boot_val FROM pg_settings WHERE name = 'jit'")).rows[0]!['boot_val'];
    expect([await jit(database), await jit(pooled)]).toEqual(['off', usual]);
    await pooled.close();
  });

  it('keeps its tables in a schema of its own', async () => {
    await database.query('CREATE SCHEMA mine');
    const own = new PostgresDatabase({ ...options, schema: 'mine' });
    const client = new MarquezClient({ fetch: (await Marquez.create({ database: own })).fetch });
    await client.emit(runEvent());
    expect((await client.listJobs().page()).totalCount).toBe(1);
    expect((await database.query("SELECT count(*) AS n FROM pg_tables WHERE schemaname = 'mine'")).rows).not.toEqual([{ n: '0' }]);
    await own.close();
  });
});
