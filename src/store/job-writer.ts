import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import { stringifyJson } from '../util/json.ts';
import { jobVersionFor, namespaceName, nonBlank } from '../util/names.ts';
import type { DatasetId } from '../util/names.ts';
import type { Instant } from '../util/time.ts';
import { randomUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';
import { text } from './rows.ts';
import { findLatestRunIds } from './run-reader.ts';

export type JobType = 'BATCH' | 'STREAM' | 'SERVICE';

export interface JobUpsert {
  readonly parentJobUuid?: Uuid;
  readonly type: JobType;
  readonly now: Instant;
  readonly namespaceUuid: Uuid;
  readonly namespaceName: string;
  /** Without the name of the parent job. */
  readonly name: string;
  readonly description: string | null;
  readonly location: string | null;
  readonly symlinkTargetUuid?: Uuid | null;
  readonly inputs: readonly DatasetId[] | null;
  readonly currentRunUuid: Uuid | null;
}

const COLUMNS = `
  uuid, type, created_at, updated_at, namespace_uuid, namespace_name, name, description, current_location,
  current_inputs, symlink_target_uuid, current_run_uuid`;
const VALUES = `
  :uuid, :type, :now, :now, :namespaceUuid, :namespaceName, :name, :description, :location,
  :inputs, :symlinkTargetUuid, :currentRunUuid`;
// The jobs that a job points to are locked before the job itself. Everyone takes the locks in this order.
const LOCK_TARGETS = `
  locked AS (
    SELECT t.uuid FROM jobs t
    WHERE t.uuid = :symlinkTargetUuid OR t.uuid IN (
      SELECT unnest(ARRAY[j.parent_job_uuid, j.symlink_target_uuid]) FROM jobs j
      WHERE j.namespace_uuid = :namespaceUuid AND j.name = :name
    )
    ORDER BY t.uuid FOR KEY SHARE
  )`;
// A trigger on the view turns these into an upsert of the table behind it.
const UPSERT = sql`
  WITH ${LOCK_TARGETS}
  INSERT INTO jobs_view (${COLUMNS}, parent_job_uuid_string)
  SELECT ${VALUES}, '' FROM (SELECT count(*) FROM locked) l
  RETURNING *`;
const UPSERT_CHILD = sql`
  WITH parent AS (SELECT uuid FROM jobs WHERE uuid = :parentJobUuid FOR KEY SHARE)
  INSERT INTO jobs_view (${COLUMNS}, parent_job_uuid) SELECT ${VALUES}, parent.uuid FROM parent
  RETURNING *`;
const LOCK = sql`SELECT uuid FROM jobs WHERE uuid = :uuid FOR NO KEY UPDATE`;

/** Creates or updates a job. Returns the row of the job that replaces it when it is a symlink. */
export async function upsertJob(db: Queryable, job: JobUpsert): Promise<Row> {
  const row = (await (job.parentJobUuid === undefined ? UPSERT : UPSERT_CHILD).first(db, {
    ...job,
    uuid: randomUuid(),
    symlinkTargetUuid: job.symlinkTargetUuid ?? null,
    inputs: job.inputs && stringifyJson(job.inputs.map(({ namespace, name }) => ({ namespace, name }))),
  }))!;
  const isReplaced = !text(row, 'name').endsWith(job.name);
  if (isReplaced) await LOCK.run(db, { uuid: text(row, 'uuid') });
  return row;
}

const NEWER_JOB = sql`
  SELECT j.* FROM jobs_view j
  INNER JOIN jobs target ON target.uuid = j.uuid
  INNER JOIN runs r ON r.uuid = target.current_run_uuid
  WHERE j.namespace_uuid = :namespaceUuid AND j.name = :name AND r.current_run_state <> 'NEW' AND r.transitioned_at > :at
  FOR NO KEY UPDATE OF target`;

/** Keep the current description, code location and inputs when recording an older run. */
export function findNewerJob(db: Queryable, namespaceUuid: Uuid, name: string, at: Instant): Promise<Row | undefined> {
  return NEWER_JOB.first(db, { namespaceUuid, name, at });
}

const RESTORE_CURRENT_RUN = sql`UPDATE jobs SET current_run_uuid = :latest WHERE uuid = :jobUuid AND current_run_uuid = :runUuid`;

/** The jobs_view trigger points at the incoming run before its transition time is known. */
export async function restoreLatestRun(db: Queryable, jobUuid: Uuid, runUuid: Uuid): Promise<boolean> {
  const latest = (await findLatestRunIds(db, [jobUuid], 1)).get(jobUuid)?.[0];
  if (!latest || latest === runUuid) return true;
  await RESTORE_CURRENT_RUN.run(db, { jobUuid, runUuid, latest });
  return false;
}

export type IoType = 'INPUT' | 'OUTPUT';

const RETIRE_IO = sql`
  UPDATE job_versions_io_mapping SET is_current_job_version = FALSE
  WHERE (job_uuid = :jobUuid OR job_symlink_target_uuid = :jobUuid)
  AND io_type = ANY(:ioTypes::text[]) AND is_current_job_version`;

/** The job does not read or write any dataset now: what it used before belongs to the past. */
export async function retireJobDatasets(db: Queryable, jobUuid: Uuid, ioTypes: readonly IoType[]): Promise<void> {
  if (ioTypes.length > 0) await RETIRE_IO.run(db, { jobUuid, ioTypes: arrayLiteral(ioTypes) });
}

const RETIRE_OTHER_IO = sql`
  UPDATE job_versions_io_mapping SET is_current_job_version = FALSE
  WHERE (job_uuid = :jobUuid OR job_symlink_target_uuid = :jobUuid)
  AND job_version_uuid <> :versionUuid AND io_type = ANY(:ioTypes::text[]) AND is_current_job_version`;
const UPSERT_IO = sql`
  INSERT INTO job_versions_io_mapping (
    job_version_uuid, dataset_uuid, io_type, job_uuid, job_symlink_target_uuid, is_current_job_version, made_current_at
  )
  SELECT :versionUuid, io.dataset_uuid, io.io_type, :jobUuid, :symlinkTargetUuid, :current, NOW()
  FROM unnest(:datasets::uuid[], :ioTypes::text[]) AS io (dataset_uuid, io_type)
  ON CONFLICT (job_version_uuid, dataset_uuid, io_type, job_uuid) DO UPDATE SET is_current_job_version = TRUE
  WHERE EXCLUDED.is_current_job_version`;
const UPSERT_VERSION = sql`
  INSERT INTO job_versions (
    uuid, created_at, updated_at, job_uuid, location, version, job_name, namespace_uuid, namespace_name
  )
  VALUES (:uuid, :now, :now, :jobUuid, :location, :version, :jobName, :namespaceUuid, :namespaceName)
  ON CONFLICT (version) DO UPDATE SET updated_at = GREATEST(job_versions.updated_at, EXCLUDED.updated_at)
  RETURNING *`;

export interface JobDatasetRef extends DatasetId {
  readonly uuid: Uuid;
}

export interface JobIo {
  readonly inputs: readonly JobDatasetRef[];
  readonly outputs: readonly JobDatasetRef[];
}

/** The version that a job has with these datasets. */
export function versionOfJob(job: Row, io: JobIo): Uuid {
  const valid = (id: DatasetId): DatasetId => ({ namespace: namespaceName(id.namespace), name: nonBlank(id.name) });
  const parent = job['parent_job_name'];
  return jobVersionFor(
    {
      namespace: namespaceName(text(job, 'namespace_name')),
      name: parent == null ? text(job, 'name') : `${parent}.${text(job, 'simple_name')}`,
    },
    io.inputs.map(valid),
    io.outputs.map(valid),
    job['current_location'] ?? null,
  );
}

/** Stores a version of a job together with the datasets it reads and writes. */
export async function upsertJobVersion(db: Queryable, job: Row, version: Uuid, io: JobIo, at: Instant, current = true): Promise<Row> {
  const row = (await UPSERT_VERSION.first(db, {
    uuid: randomUuid(),
    now: at,
    jobUuid: text(job, 'uuid'),
    location: job['current_location'] ?? null,
    version,
    jobName: text(job, 'name'),
    namespaceUuid: text(job, 'namespace_uuid'),
    namespaceName: text(job, 'namespace_name'),
  }))!;
  const list = (datasets: readonly JobDatasetRef[], ioType: IoType): [Uuid, IoType][] =>
    [...new Set(datasets.map((dataset) => dataset.uuid))].map((uuid) => [uuid, ioType]);
  const all = [...list(io.inputs, 'INPUT'), ...list(io.outputs, 'OUTPUT')];
  if (all.length > 0) {
    const target = { versionUuid: text(row, 'uuid'), jobUuid: text(row, 'job_uuid') };
    if (current) await RETIRE_OTHER_IO.run(db, { ...target, ioTypes: arrayLiteral([...new Set(all.map(([, ioType]) => ioType))]) });
    await UPSERT_IO.run(db, {
      ...target,
      current,
      symlinkTargetUuid: job['symlink_target_uuid'] ?? null,
      datasets: arrayLiteral(all.map(([uuid]) => uuid)),
      ioTypes: arrayLiteral(all.map(([, ioType]) => ioType)),
    });
  }
  return row;
}

const SET_CURRENT_VERSION = sql`UPDATE jobs SET updated_at = :now, current_version_uuid = :versionUuid WHERE uuid = :jobUuid`;

export async function setCurrentJobVersion(db: Queryable, jobUuid: Uuid, versionUuid: Uuid, at: Instant): Promise<void> {
  await SET_CURRENT_VERSION.run(db, { jobUuid, versionUuid, now: at });
}

const LINK_RUN = sql`
  WITH run AS (UPDATE runs SET job_version_uuid = :versionUuid WHERE uuid = :runUuid),
    version AS (
      UPDATE job_versions SET updated_at = GREATEST(updated_at, :now), latest_run_uuid = :runUuid
      WHERE uuid = :versionUuid AND (:current OR latest_run_uuid IS NULL
        OR (SELECT transitioned_at FROM runs WHERE uuid = job_versions.latest_run_uuid) < :now)
    )
  UPDATE job_facets SET job_version_uuid = :versionUuid WHERE run_uuid = :runUuid`;

/** Link every run, including historical ones that share a version with a later run. */
export async function linkRunToJobVersion(db: Queryable, runUuid: Uuid, versionUuid: Uuid, at: Instant, current = true): Promise<void> {
  await LINK_RUN.run(db, { runUuid, versionUuid, now: at, current });
}

const FIND_RUN_IO = sql`
  SELECT 'INPUT' AS io_type, v.dataset_uuid, v.namespace_name, v.dataset_name
  FROM dataset_versions v INNER JOIN runs_input_mapping m ON m.dataset_version_uuid = v.uuid
  WHERE m.run_uuid = :runUuid
  UNION
  SELECT 'OUTPUT', dataset_uuid, namespace_name, dataset_name FROM dataset_versions WHERE run_uuid = :runUuid`;

/** The datasets that a run has read and written so far. */
export async function findRunIo(db: Queryable, runUuid: Uuid): Promise<JobIo> {
  const rows = await FIND_RUN_IO.all(db, { runUuid });
  const pick = (ioType: IoType): JobDatasetRef[] =>
    rows
      .filter((row) => row['io_type'] === ioType)
      .map((row) => ({ uuid: text(row, 'dataset_uuid'), namespace: text(row, 'namespace_name'), name: text(row, 'dataset_name') }));
  return { inputs: pick('INPUT'), outputs: pick('OUTPUT') };
}

const VERSION_EXISTS = sql`SELECT EXISTS (SELECT 1 FROM job_versions WHERE version = :version)`;

export function jobVersionExists(db: Queryable, version: Uuid): Promise<boolean> {
  return VERSION_EXISTS.exists(db, { version });
}
