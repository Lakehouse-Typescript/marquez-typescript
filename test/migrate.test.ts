import { afterEach, beforeEach, expect, it } from 'vitest';

import { compareVersions, migrations } from '../src/db/migrate.ts';
import { PgliteDatabase } from '../src/db/pglite.ts';
import { Marquez, migrate, PendingMigrationsError } from '../src/index.ts';

let database: PgliteDatabase;
beforeEach(async () => {
  database = await PgliteDatabase.open();
});
afterEach(() => database.close());

const HISTORY = 'SELECT version, description, type, script, success FROM flyway_schema_history ORDER BY installed_rank';

it('creates the tables once, with the history of Flyway', async () => {
  const steps: string[] = [];
  const applied = await migrate(database, { onStep: ({ description }) => steps.push(description), installedBy: 'someone' });
  expect(applied).toHaveLength(migrations().length);
  expect(steps).toEqual(applied.map(({ description }) => description));
  const { rows } = await database.query(HISTORY);
  expect(rows[0]).toEqual({ version: '1', description: expect.any(String), type: 'SQL', script: expect.stringMatching(/^V1__.*\.sql$/), success: 't' });
  expect(rows).toHaveLength(applied.length);
  expect((await database.query('SELECT DISTINCT installed_by FROM flyway_schema_history')).rows).toEqual([{ installed_by: 'someone' }]);
  expect(await migrate(database)).toEqual([]);
});

it('leaves a database with other tables as it is', async () => {
  await database.query('CREATE TABLE jobs (id INT)');
  await expect(migrate(database)).rejects.toThrow('Migration 1 (');
  expect((await database.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows).toEqual([{ tablename: 'jobs' }]);
});

it('can be started twice at the same time', async () => {
  expect((await Promise.all([migrate(database), migrate(database)])).map(({ length }) => length)).toEqual([migrations().length, 0]);
});

it('starts only when the tables are up to date', async () => {
  await expect(Marquez.create({ database, migrate: false })).rejects.toThrow(PendingMigrationsError);
  await Marquez.create({ database });
  await Marquez.create({ database, migrate: false });
});

it('upgrades a database in which two jobs have the same full name', async () => {
  // The tables as they were in 2023, before jobs had their full name.
  const old = migrations().filter(({ version }) => version !== null && compareVersions(version, '61') < 0);
  await database.session(async (session) => {
    for (const { run } of old) await run(session);
  });
  await database.query(`CREATE TABLE flyway_schema_history (installed_rank INT PRIMARY KEY, version VARCHAR(50), description VARCHAR(200) NOT NULL,
    type VARCHAR(20) NOT NULL, script VARCHAR(1000) NOT NULL, checksum INTEGER, installed_by VARCHAR(100) NOT NULL,
    installed_on TIMESTAMP NOT NULL DEFAULT now(), execution_time INTEGER NOT NULL, success BOOLEAN NOT NULL)`);
  await database.query("INSERT INTO flyway_schema_history VALUES (1, '60', 'old', 'SQL', 'V60__old.sql', 0, 'x', now(), 0, true)");
  await database.query("INSERT INTO namespaces (uuid, created_at, updated_at, name) VALUES (gen_random_uuid(), now(), now(), 'etl')");
  const add = async (name: string, parent: string | null) => {
    await database.query(
      `INSERT INTO jobs (uuid, type, created_at, updated_at, namespace_uuid, namespace_name, name, parent_job_uuid)
       SELECT gen_random_uuid(), 'BATCH', now(), now(), n.uuid, n.name, $1, (SELECT uuid FROM jobs WHERE name = $2) FROM namespaces n`,
      [name, parent],
    );
    await database.query(
      `INSERT INTO jobs_fqn (uuid, namespace_uuid, namespace_name, parent_job_name, job_fqn)
       SELECT uuid, namespace_uuid, namespace_name, $2::text, concat_ws('.', $2::text, name) FROM jobs WHERE name = $1`,
      [name, parent],
    );
  };
  await add('a', null);
  await add('a.b', null);
  await add('b.c', 'a');
  await add('c', 'a.b');
  await migrate(database);
  const { rows } = await database.query('SELECT name, symlink_target_uuid IS NULL AS own FROM jobs ORDER BY name');
  expect(rows).toHaveLength(4);
  expect(rows.map(({ name }) => name)).toContain('a.b.c');
  expect(rows.filter(({ own }) => own === 'f')).toHaveLength(1);
});
