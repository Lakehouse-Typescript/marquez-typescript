import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import type { Facets, Run, RunDatasetVersion, RunFacets, RunState } from '../model.ts';
import { isJsonObject } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { millisBetween } from '../util/time.ts';
import type { Uuid } from '../util/uuid.ts';
import { latestFacets } from './facets.ts';
import { instant, instantOrNull, jsonObject, jsonObjects, text, textOrNull } from './rows.ts';

/** A run together with what the API does not show in its place. */
export interface FoundRun {
  readonly run: Run;
  readonly uuid: Uuid;
  readonly namespace: string;
  readonly jobName: string;
}

const versions = (from: string): string => `(
  SELECT json_agg(json_build_object(
    'namespace', v.namespace_name, 'name', v.dataset_name, 'version', v.version, 'uuid', v.uuid
  ) ORDER BY v.namespace_name, v.dataset_name, v.created_at, v.uuid)
  FROM ${from}
)`;

// A retry can arrive after completion. Pick the newest report for each facet
// before sending it to the client, and keep both sides of a read/write separate.
const DATASET_FACETS = `(
  SELECT json_object_agg(g.io || ':' || g.version, g.facets)
  FROM (
    SELECT l.version, l.io, json_object_agg(l.name, l.facet -> l.name) AS facets
    FROM (
      SELECT DISTINCT ON (f.dataset_version_uuid, upper(f.type), f.name)
        f.dataset_version_uuid AS version, upper(f.type) AS io, f.name, f.facet
      FROM dataset_facets f
      WHERE f.run_uuid = r.uuid AND f.dataset_version_uuid IS NOT NULL AND upper(f.type) IN ('INPUT', 'OUTPUT')
      ORDER BY f.dataset_version_uuid, upper(f.type), f.name, f.lineage_event_time DESC, f.created_at DESC
    ) l
    GROUP BY l.version, l.io
  ) g
)`;

/** Selects runs with everything that belongs to them. `picked` yields their ids and positions. */
const select = (picked: string): Statement => sql`
  WITH picked (uuid, position) AS (${picked})
  SELECT r.*, a.args, jv.version AS job_version,
    ${latestFacets('run_facets f WHERE f.run_uuid = r.uuid')} AS facets,
    ${versions('runs_input_mapping m INNER JOIN dataset_versions v ON v.uuid = m.dataset_version_uuid WHERE m.run_uuid = r.uuid')} AS input_versions,
    ${versions('dataset_versions v WHERE v.run_uuid = r.uuid')} AS output_versions,
    ${DATASET_FACETS} AS dataset_facets
  FROM picked
  INNER JOIN runs_view r ON r.uuid = picked.uuid
  LEFT JOIN run_args a ON a.uuid = r.run_args_uuid
  LEFT JOIN job_versions jv ON jv.uuid = r.job_version_uuid
  ORDER BY picked.position`;

type Io = 'INPUT' | 'OUTPUT';

function toRunVersions(row: Row, io: Io, facets: Record<string, Json>): RunDatasetVersion[] {
  return jsonObjects(row, io === 'INPUT' ? 'input_versions' : 'output_versions').map((version) => {
    const { namespace, name, uuid } = version as Record<string, string>;
    const values = facets[`${io}:${uuid}`];
    return {
      datasetVersionId: { namespace: namespace!, name: name!, version: version['version'] as string },
      facets: isJsonObject(values) ? values : {},
    };
  });
}

function toArgs(args: Record<string, Json>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(args).map(([name, value]) => [name, isJsonObject(value) || Array.isArray(value) ? JSON.stringify(value) : String(value)]),
  );
}

/** Maps a row of `runs` with its related columns. */
function toFoundRun(row: Row): FoundRun {
  const uuid = text(row, 'uuid');
  const namespace = text(row, 'namespace_name');
  const jobName = text(row, 'job_name');
  const jobVersion = textOrNull(row, 'job_version');
  const startedAt = instantOrNull(row, 'started_at');
  const endedAt = instantOrNull(row, 'ended_at');
  const datasetFacets = jsonObject(row, 'dataset_facets');
  const run: Run = {
    id: uuid,
    createdAt: instant(row, 'created_at'),
    updatedAt: instant(row, 'updated_at'),
    nominalStartTime: instantOrNull(row, 'nominal_start_time'),
    nominalEndTime: instantOrNull(row, 'nominal_end_time'),
    state: (textOrNull(row, 'current_run_state') ?? 'NEW') as RunState,
    startedAt,
    endedAt,
    durationMs: startedAt !== null && endedAt !== null ? millisBetween(startedAt, endedAt) : null,
    args: toArgs(jsonObject(row, 'args')),
    jobVersion: jobVersion === null ? null : { namespace, name: jobName, version: jobVersion },
    inputDatasetVersions: toRunVersions(row, 'INPUT', datasetFacets),
    outputDatasetVersions: toRunVersions(row, 'OUTPUT', datasetFacets),
    facets: jsonObject(row, 'facets') as Facets,
  };
  return { run, uuid, namespace, jobName };
}

const FIND = select('SELECT u.uuid, u.position FROM unnest(:uuids::uuid[]) WITH ORDINALITY AS u (uuid, position)');

/** Finds runs by id. */
export async function findRuns(db: Queryable, uuids: Iterable<Uuid>): Promise<Map<Uuid, FoundRun>> {
  const wanted = [...new Set(uuids)];
  if (wanted.length === 0) return new Map();
  const rows = await FIND.all(db, { uuids: arrayLiteral(wanted) });
  return new Map(rows.map((row) => [text(row, 'uuid'), toFoundRun(row)]));
}

export async function findRun(db: Queryable, uuid: Uuid): Promise<FoundRun | undefined> {
  return (await findRuns(db, [uuid])).get(uuid);
}

const LIST = select(`
  SELECT r.uuid, row_number() OVER (ORDER BY r.started_at DESC NULLS LAST, r.created_at DESC, r.uuid)
  FROM runs r
  WHERE r.job_uuid IN (
    SELECT j.uuid FROM jobs_view j WHERE j.namespace_name = :namespace AND (j.name = :name OR :name = ANY (j.aliases))
  )
  ORDER BY r.started_at DESC NULLS LAST, r.created_at DESC, r.uuid
  LIMIT :limit OFFSET :offset`);

/** Lists the runs of a job, the last started one first. */
export async function listRuns(db: Queryable, namespace: string, name: string, limit: number, offset: number): Promise<Run[]> {
  return (await LIST.all(db, { namespace, name, limit, offset })).map((row) => toFoundRun(row).run);
}

const LATEST = select(`
  SELECT r.uuid, row_number() OVER (ORDER BY r.transitioned_at DESC, r.started_at DESC, r.created_at DESC, r.uuid)
  FROM runs r
  WHERE r.job_uuid = :jobUuid OR r.job_uuid IN (SELECT j.uuid FROM jobs j WHERE j.symlink_target_uuid = :jobUuid)
  ORDER BY r.transitioned_at DESC, r.started_at DESC, r.created_at DESC, r.uuid
  LIMIT :limit`);

/** The latest runs of a job and of the jobs that it replaces. */
export async function findLatestRuns(db: Queryable, jobUuid: Uuid, limit: number): Promise<Run[]> {
  return (await LATEST.all(db, { jobUuid, limit })).map((row) => toFoundRun(row).run);
}

const LATEST_IDS = sql`
  WITH family AS (
    SELECT uuid AS job_uuid, uuid FROM unnest(:jobUuids::uuid[]) AS u (uuid)
    UNION ALL
    SELECT symlink_target_uuid, uuid FROM jobs WHERE symlink_target_uuid = ANY (:jobUuids::uuid[])
  ),
  latest AS (
    SELECT f.job_uuid, r.*, row_number() OVER (
      PARTITION BY f.job_uuid ORDER BY r.transitioned_at DESC, r.started_at DESC, r.created_at DESC, r.uuid
    ) AS position
    FROM family f CROSS JOIN LATERAL (
      SELECT uuid, transitioned_at, started_at, created_at FROM runs WHERE job_uuid = f.uuid
      ORDER BY transitioned_at DESC, started_at DESC, created_at DESC, uuid LIMIT :limit
    ) r
  )
  SELECT job_uuid, uuid FROM latest WHERE position <= :limit ORDER BY job_uuid, position`;

/** The ids of the latest runs of several jobs, by the id of the job. */
export async function findLatestRunIds(db: Queryable, jobUuids: readonly Uuid[], limit: number): Promise<Map<Uuid, Uuid[]>> {
  const ids = new Map<Uuid, Uuid[]>(jobUuids.map((uuid) => [uuid, []]));
  if (jobUuids.length === 0) return ids;
  for (const row of await LATEST_IDS.all(db, { jobUuids: arrayLiteral(jobUuids), limit })) ids.get(text(row, 'job_uuid'))!.push(text(row, 'uuid'));
  return ids;
}

const EXISTS = sql`SELECT EXISTS (SELECT 1 FROM runs WHERE uuid = :uuid)`;

export function runExists(db: Queryable, uuid: Uuid): Promise<boolean> {
  return EXISTS.exists(db, { uuid });
}

const COUNT = sql`SELECT count(*) FROM runs WHERE namespace_name = :namespace AND job_name = :name`;

export function countRuns(db: Queryable, namespace: string, name: string): Promise<number> {
  return COUNT.count(db, { namespace, name });
}

const RUN_FACETS = sql`SELECT ${latestFacets('run_facets f WHERE f.run_uuid = :runUuid')} AS facets`;
const JOB_FACETS = sql`SELECT ${latestFacets('job_facets f WHERE f.run_uuid = :runUuid')} AS facets`;

/** The facets that the events of a run carried for the run itself or for its job. */
export async function findFacetsOfRun(db: Queryable, runUuid: Uuid, of: 'run' | 'job'): Promise<RunFacets | null> {
  const row = await (of === 'run' ? RUN_FACETS : JOB_FACETS).first(db, { runUuid });
  return row?.['facets'] == null ? null : { runId: runUuid, facets: jsonObject(row, 'facets') };
}
