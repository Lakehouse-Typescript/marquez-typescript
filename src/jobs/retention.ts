import type { Database } from '../db/driver.ts';
import { transactionWithRetry } from '../db/retry.ts';
import { sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import type { Logger } from '../server/logger.ts';
import { SILENT } from '../server/logger.ts';

export interface RetentionOptions {
  /** Metadata that is older than this many days is deleted. The default is 7. */
  readonly retentionDays?: number | undefined;
  /** How many rows one transaction deletes at most. The default is 1,000. */
  readonly rowsPerBatch?: number | undefined;
  /** Only count what would be deleted. */
  readonly dryRun?: boolean | undefined;
  readonly logger?: Logger | undefined;
}

/** What a job or a dataset has goes before the job or the dataset itself, so every step stays small. */
const RETAINED = ['runs', 'job versions', 'jobs', 'dataset versions', 'datasets', 'lineage events'] as const;

/** The number of deleted rows. On a dry run, the number of rows that are old enough to be deleted now. */
export type RetentionResult = Readonly<Record<(typeof RETAINED)[number], number>>;

const CUTOFF = `CURRENT_TIMESTAMP - make_interval(days => :days::integer)`;

interface Expired {
  readonly table: string;
  readonly where: string;
}

/** What to delete from each table. A version stays as long as something newer still uses it. */
const EXPIRED: Readonly<Record<(typeof RETAINED)[number], Expired>> = {
  runs: { table: 'runs', where: `x.updated_at < ${CUTOFF}` },
  'job versions': {
    table: 'job_versions',
    where: `x.created_at < ${CUTOFF}
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.current_version_uuid = x.uuid AND j.updated_at >= ${CUTOFF})`,
  },
  jobs: { table: 'jobs', where: `x.updated_at < ${CUTOFF}` },
  'dataset versions': {
    table: 'dataset_versions',
    where: `x.created_at < ${CUTOFF}
      AND NOT EXISTS (
        SELECT 1 FROM runs_input_mapping m INNER JOIN runs r ON r.uuid = m.run_uuid
        WHERE m.dataset_version_uuid = x.uuid AND r.created_at >= ${CUTOFF}
      )
      AND NOT EXISTS (SELECT 1 FROM datasets d WHERE d.current_version_uuid = x.uuid AND d.updated_at >= ${CUTOFF})`,
  },
  datasets: {
    table: 'datasets',
    where: `x.updated_at < ${CUTOFF}
      AND NOT EXISTS (
        SELECT 1 FROM job_versions_io_mapping m INNER JOIN job_versions v ON v.uuid = m.job_version_uuid
        WHERE m.dataset_uuid = x.uuid AND v.created_at >= ${CUTOFF}
      )`,
  },
  'lineage events': { table: 'lineage_events', where: `x.event_time < ${CUTOFF}` },
};

// Rows that someone else works with are left for the next time.
const removal = ({ table, where }: Expired): Statement => sql`
  DELETE FROM ${table} WHERE ctid = ANY (ARRAY(
    SELECT x.ctid FROM ${table} x WHERE ${where} LIMIT :limit FOR UPDATE OF x SKIP LOCKED
  ))`;

// The tags of a job do not go away with it, and a job takes its child jobs with it.
const removalOfJobs = ({ where }: Expired): Statement => sql`
  WITH RECURSIVE expired AS MATERIALIZED (
    SELECT x.uuid FROM jobs x WHERE ${where} LIMIT :limit FOR UPDATE OF x SKIP LOCKED
  ),
  family AS (
    SELECT uuid FROM expired
    UNION
    SELECT j.uuid FROM family f INNER JOIN jobs j ON j.parent_job_uuid = f.uuid OR j.symlink_target_uuid = f.uuid
  ),
  untagged AS (DELETE FROM jobs_tag_mapping WHERE job_uuid IN (SELECT uuid FROM family))
  DELETE FROM jobs WHERE uuid IN (SELECT uuid FROM expired)`;

const STATEMENTS = RETAINED.map((name) => {
  const expired = EXPIRED[name];
  return {
    name,
    count: sql`SELECT count(*) FROM ${expired.table} x WHERE ${expired.where}`,
    remove: name === 'jobs' ? removalOfJobs(expired) : removal(expired),
  };
});

const HAS_EXPIRED = sql`SELECT ${RETAINED.slice(0, -1)
  .map((name) => `EXISTS (SELECT 1 FROM ${EXPIRED[name].table} x WHERE ${EXPIRED[name].where})`)
  .join(' OR ')} AS expired`;

// PostgreSQL looks for the rows that refer to a deleted row. Without these it reads the whole table each time.
const INDEXES: readonly (readonly [table: string, column: string])[] = [
  ['dataset_schema_versions', 'dataset_uuid'],
  ['dataset_schema_versions_field_mapping', 'dataset_field_uuid'],
  ['dataset_versions', 'dataset_schema_version_uuid'],
  ['job_versions_io_mapping', 'dataset_uuid'],
  ['runs', 'job_version_uuid'],
  ['runs_input_mapping', 'dataset_version_uuid'],
];
const INDEXED = sql`
  SELECT EXISTS (
    SELECT 1 FROM pg_index i INNER JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = to_regclass(:table) AND i.indisvalid AND a.attname = :column
  ) AS indexed`;

/** Adds the indexes that make deleting fast. The server goes on in the meantime. */
async function ensureIndexes(database: Database, logger: Logger): Promise<void> {
  for (const [table, column] of INDEXES) {
    if (await INDEXED.exists(database, { table, column })) continue;
    const name = `${table.replace('dataset_schema_versions', 'schema_versions')}_${column}_retention_idx`;
    logger.info(`Adding an index for ${table} (${column})`);
    await database.session(async (session) => {
      // What is left of an interrupted attempt is not used and goes away first.
      await session.execute(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
      await session.execute(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${table} (${column})`);
    });
  }
}

/** Deletes metadata that was not used for some days, in small steps so that the server can go on. */
export async function applyRetention(database: Database, options: RetentionOptions = {}): Promise<RetentionResult> {
  const { retentionDays = 7, rowsPerBatch = 1000, dryRun = false, logger = SILENT } = options;
  for (const [name, value] of Object.entries({ retentionDays, rowsPerBatch })) {
    if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer, not ${value}`);
  }
  const result: Record<string, number> = {};
  if (!dryRun && (await HAS_EXPIRED.exists(database, { days: retentionDays }))) await ensureIndexes(database, logger);
  for (const { name, count, remove } of STATEMENTS) {
    if (dryRun) {
      result[name] = await count.count(database, { days: retentionDays });
      logger.info(`A retention policy of ${retentionDays} days will delete ${result[name]} ${name}`);
      continue;
    }
    let total = 0;
    for (let deleted = rowsPerBatch; deleted === rowsPerBatch; total += deleted) {
      deleted = await transactionWithRetry(database, (tx) => remove.run(tx, { days: retentionDays, limit: rowsPerBatch }));
    }
    result[name] = total;
    logger.info(`Deleted ${total} ${name} by a retention policy of ${retentionDays} days`);
  }
  return result as RetentionResult;
}
