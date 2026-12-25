import { crc32, utf8 } from '../util/hash.ts';
import { CODE_MIGRATIONS } from './code-migrations.ts';
import type { Database, Session } from './driver.ts';
import { runWithUniqueJobNames } from './job-names.ts';
import { SQL_MIGRATIONS } from './migrations.generated.ts';

export interface Migration {
  /** `null` for a repeatable migration, which runs again when its text changes. */
  readonly version: string | null;
  readonly description: string;
  readonly script: string;
  readonly type: 'SQL' | 'JDBC';
  readonly checksum: number | null;
  /** Whether it can run in a transaction while the database has data. */
  readonly transactional: boolean;
  /** `isNew` says that the database is empty, and that the step runs in the transaction that fills it. */
  readonly run: (session: Session, isNew?: boolean) => Promise<void>;
}

export interface MigrateOptions {
  /** The history table. Defaults to `flyway_schema_history`. */
  readonly table?: string | undefined;
  /** Written to the history. Defaults to the database user. */
  readonly installedBy?: string | undefined;
  /** Called before each step. */
  readonly onStep?: ((migration: Migration) => void) | undefined;
}

export class PendingMigrationsError extends Error {
  override name = 'PendingMigrationsError';
  readonly pending: readonly Migration[];

  constructor(pending: readonly Migration[]) {
    super(
      `The database has ${pending.length} pending migrations. Run "marquez db-migrate", or set MIGRATE_ON_STARTUP=true to apply them at startup.`,
    );
    this.pending = pending;
  }
}

/** The Flyway checksum of a script: CRC-32 over its lines without line breaks. */
export function scriptChecksum(script: string): number {
  const lines = script.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  return lines.reduce((crc, line) => crc32(utf8(line), crc), 0);
}

export function compareVersions(a: string, b: string): number {
  const x = a.split('.');
  const y = b.split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = Number(x[i] ?? 0) - Number(y[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Lets a script that looks for a view in `public` find it in the schema of the connection. */
const forAnySchema = (sql: string): string => sql.replaceAll("table_schema='public'", 'table_schema = current_schema()');

const CONCURRENTLY = /\bCONCURRENTLY\b/i;

let cached: readonly Migration[] | undefined;

/** All steps in the order they are applied. */
export function migrations(): readonly Migration[] {
  if (cached) return cached;
  const versioned: Migration[] = [];
  const repeatable: Migration[] = [];
  for (const { version, description, script, sql } of SQL_MIGRATIONS) {
    const migration: Migration = {
      version,
      description,
      script,
      type: 'SQL',
      checksum: scriptChecksum(sql),
      transactional: !CONCURRENTLY.test(sql),
      run: (session, isNew) => {
        if (version === '61') return runWithUniqueJobNames(session, sql);
        return session.execute(isNew ? forAnySchema(sql).replace(CONCURRENTLY, '') : forAnySchema(sql));
      },
    };
    (version === null ? repeatable : versioned).push(migration);
  }
  for (const { version, description, script, run } of CODE_MIGRATIONS) {
    versioned.push({ version, description, script, type: 'JDBC', checksum: null, transactional: false, run });
  }
  versioned.sort((a, b) => compareVersions(a.version!, b.version!));
  cached = [...versioned, ...repeatable];
  return cached;
}

interface History {
  readonly exists: boolean;
  readonly lastRank: number;
  readonly pending: readonly Migration[];
}

const quote = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

async function readHistory(session: Session, table: string): Promise<History> {
  const found = await session.query('SELECT to_regclass($1) IS NOT NULL AS exists', [quote(table)]);
  if (found.rows[0]?.exists !== 't') return { exists: false, lastRank: 0, pending: migrations() };
  const { rows } = await session.query(
    `SELECT installed_rank, version, type, script, checksum, success FROM ${quote(table)} ORDER BY installed_rank`,
  );
  const applied = new Set<string>();
  const repeated = new Map<string, number>();
  let newest: string | undefined;
  let lastRank = 0;
  for (const row of rows) {
    lastRank = Math.max(lastRank, Number(row.installed_rank));
    if (row.success !== 't') continue;
    if (row.version == null) {
      repeated.set(row.script!, Number(row.checksum));
    } else {
      applied.add(row.version);
      if (newest === undefined || compareVersions(row.version, newest) > 0) newest = row.version;
    }
  }
  const pending = migrations().filter(({ version, script, checksum }) =>
    version === null
      ? repeated.get(script) !== checksum
      : !applied.has(version) && (newest === undefined || compareVersions(version, newest) > 0),
  );
  return { exists: true, lastRank, pending };
}

const createHistory = (table: string): string => `
  CREATE TABLE ${quote(table)} (
      "installed_rank" INT NOT NULL,
      "version" VARCHAR(50),
      "description" VARCHAR(200) NOT NULL,
      "type" VARCHAR(20) NOT NULL,
      "script" VARCHAR(1000) NOT NULL,
      "checksum" INTEGER,
      "installed_by" VARCHAR(100) NOT NULL,
      "installed_on" TIMESTAMP NOT NULL DEFAULT now(),
      "execution_time" INTEGER NOT NULL,
      "success" BOOLEAN NOT NULL,
      CONSTRAINT ${quote(`${table}_pk`)} PRIMARY KEY ("installed_rank")
  );
  CREATE INDEX ${quote(`${table}_s_idx`)} ON ${quote(table)} ("success")`;

/** The lock Flyway takes: its magic number plus a hash of the quoted table name. */
function lockNumber(table: string, schema: string): string {
  const name = `"${schema}"."${table}"`;
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (Math.imul(hash, 31) + name.charCodeAt(i)) | 0;
  const magic = (0x46n << 40n) + (0x6cn << 32n) + (0x79n << 24n) + (0x77n << 16n) + (0x61n << 8n) + 0x79n;
  return String(magic + BigInt(hash));
}

const sleep = (millis: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, millis));

export function pendingMigrations(db: Database, options: MigrateOptions = {}): Promise<readonly Migration[]> {
  return db.session(async (session) => (await readHistory(session, options.table ?? 'flyway_schema_history')).pending);
}

/**
 * Brings the database to the current schema and returns the applied steps. The history is kept in Flyway's
 * format, so the reference server and this one see each other's migrations.
 */
export function migrate(db: Database, options: MigrateOptions = {}): Promise<readonly Migration[]> {
  const table = options.table ?? 'flyway_schema_history';
  return db.session(async (session) => {
    const history = await readHistory(session, table);
    if (history.pending.length === 0) return [];
    const { rows } = await session.query('SELECT current_schema() AS schema, current_user::text AS role');
    const lock = lockNumber(table, rows[0]?.schema ?? 'public');
    const applyAll = async (on: Session, { exists, lastRank, pending }: History): Promise<readonly Migration[]> => {
      let rank = lastRank;
      for (const migration of pending) {
        options.onStep?.(migration);
        rank++;
        await apply(on, migration, rank, table, options.installedBy ?? rows[0]?.role ?? 'marquez', !exists);
      }
      return pending;
    };
    if (!history.exists) {
      // A new database gets all of its tables or none.
      const created = await whenFree(() =>
        session.transaction(async (tx) => {
          if (!(await isTrue(tx, 'SELECT pg_try_advisory_xact_lock($1) AS ok', lock))) return undefined;
          const current = await readHistory(tx, table);
          if (current.exists) return [];
          await tx.execute(createHistory(table));
          return applyAll(tx, current);
        }),
      );
      // Another server may have made the tables in the meantime.
      if (created.length > 0 || (await readHistory(session, table)).pending.length === 0) return created;
    }
    await whenFree(async () => (await isTrue(session, 'SELECT pg_try_advisory_lock($1) AS ok', lock)) || undefined);
    try {
      return await applyAll(session, await readHistory(session, table));
    } finally {
      await session.query('SELECT pg_advisory_unlock($1)', [lock]).catch(() => undefined);
    }
  });
}

const isTrue = async (session: Session, query: string, lock: string): Promise<boolean> =>
  (await session.query(query, [lock])).rows[0]?.ok === 't';

/** Tries again until another server is done, which `undefined` stands for. */
async function whenFree<T>(attempt: () => Promise<T | undefined>): Promise<T> {
  for (;;) {
    const result = await attempt();
    if (result !== undefined) return result;
    await sleep(200);
  }
}

async function apply(session: Session, migration: Migration, rank: number, table: string, installedBy: string, isNew: boolean): Promise<void> {
  const step = async (on: Session): Promise<void> => {
    const started = performance.now();
    await migration.run(on, isNew);
    await on.query(
      `INSERT INTO ${quote(table)} (installed_rank, version, description, type, script, checksum, installed_by, execution_time, success)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
      [
        rank,
        migration.version,
        migration.description,
        migration.type,
        migration.script,
        migration.checksum,
        installedBy,
        Math.round(performance.now() - started),
      ],
    );
  };
  try {
    await (migration.transactional && !isNew ? session.transaction(step) : step(session));
  } catch (error) {
    const name = migration.version === null ? migration.description : `${migration.version} (${migration.description})`;
    throw new Error(`Migration ${name} failed: ${(error as Error).message}`, { cause: error });
  }
}
