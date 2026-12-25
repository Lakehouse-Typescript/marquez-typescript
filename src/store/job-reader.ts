import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import type { DatasetId, Facets, Job, JobType, JobVersion, Run, RunState } from '../model.ts';
import { isJsonObject } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { compareDatasetIds, uniqueDatasetIds } from '../util/names.ts';
import { toUrl } from '../util/uri.ts';
import type { Uuid } from '../util/uuid.ts';
import { latestFacets } from './facets.ts';
import { instant, jsonObject, jsonObjects, list, text, textOrNull } from './rows.ts';
import { findLatestRunIds, findLatestRuns, findRuns } from './run-reader.ts';

/** A job without its runs, together with ids that the API does not show. */
export interface FoundJob {
  readonly job: Job;
  readonly uuid: Uuid;
  readonly currentRunUuid: Uuid | null;
}

const HAS_NAME = 'j.namespace_name = :namespace AND (j.name = :name OR :name = ANY (j.aliases))';

const FIND_ROW = sql`SELECT * FROM jobs_view j WHERE ${HAS_NAME}`;

/** Finds a job by its name or by the name of a job that it replaces. */
export function findJobRow(db: Queryable, namespace: string, name: string): Promise<Row | undefined> {
  return FIND_ROW.first(db, { namespace, name });
}

const EXISTS = sql`SELECT EXISTS (SELECT 1 FROM jobs_view j WHERE j.namespace_name = :namespace AND j.name = :name)`;

export function jobExists(db: Queryable, namespace: string, name: string): Promise<boolean> {
  return EXISTS.exists(db, { namespace, name });
}

export function toLocation(row: Row, column: string): string | null {
  const location = row[column];
  return location == null ? null : toUrl(location);
}

const toDatasetIds = (row: Row, column: string): DatasetId[] =>
  uniqueDatasetIds(jsonObjects(row, column).map((id) => ({ namespace: String(id['namespace']), name: String(id['name']) })));

function toLabels(facets: Facets): string[] {
  const jobType = facets['jobType'] as Json | undefined;
  if (!isJsonObject(jobType)) return [];
  return ['jobType', 'integration'].flatMap((key) => (jobType[key] == null ? [] : [String(jobType[key])]));
}

function toFoundJob(row: Row): FoundJob {
  const namespace = text(row, 'namespace_name');
  const name = text(row, 'name');
  const facets = jsonObject(row, 'facets') as Facets;
  return {
    uuid: text(row, 'uuid'),
    currentRunUuid: textOrNull(row, 'current_run_uuid'),
    job: {
      id: { namespace, name },
      type: text(row, 'type') as JobType,
      name,
      simpleName: text(row, 'simple_name'),
      parentJobName: textOrNull(row, 'parent_job_name'),
      parentJobUuid: textOrNull(row, 'parent_job_uuid'),
      createdAt: instant(row, 'created_at'),
      updatedAt: instant(row, 'updated_at'),
      namespace,
      inputs: toDatasetIds(row, 'current_inputs'),
      outputs: [],
      location: toLocation(row, 'current_location'),
      description: textOrNull(row, 'description'),
      latestRun: null,
      latestRuns: null,
      facets,
      currentVersion: textOrNull(row, 'current_version_uuid'),
      labels: toLabels(facets),
      tags: list(row, 'tags'),
    },
  };
}

const datasetIdsOf = (versions: Run['inputDatasetVersions']): DatasetId[] =>
  uniqueDatasetIds(versions.map(({ datasetVersionId: { namespace, name } }) => ({ namespace, name }))).sort(compareDatasetIds);

/** Adds runs to a job. Its inputs and outputs are those of the latest run. */
function withRuns(job: Job, runs: readonly Run[]): Job {
  const [latestRun] = runs;
  if (!latestRun) return job;
  return {
    ...job,
    inputs: datasetIdsOf(latestRun.inputDatasetVersions),
    outputs: datasetIdsOf(latestRun.outputDatasetVersions),
    latestRun,
    latestRuns: runs,
  };
}

const TAGS = `(
  SELECT array_agg(t.name ORDER BY t.name) FROM jobs_tag_mapping m INNER JOIN tags t ON t.uuid = m.tag_uuid
  WHERE m.job_uuid = j.uuid
) AS tags`;

const FIND = sql`
  SELECT j.*, ${TAGS}, ${latestFacets('job_facets f WHERE f.job_version_uuid = j.current_version_uuid')} AS facets
  FROM jobs_view j WHERE ${HAS_NAME}`;

export async function findJob(db: Queryable, namespace: string, name: string): Promise<FoundJob | undefined> {
  const row = await FIND.first(db, { namespace, name });
  return row && toFoundJob(row);
}

// All names of the datasets that a job version uses, as JSON.
const ioOf = (versionUuid: string, ioType: 'INPUT' | 'OUTPUT'): string => `(
  SELECT json_agg(json_build_object('namespace', d.namespace_name, 'name', d.name) ORDER BY d.namespace_name, d.name)
  FROM datasets_view d
  WHERE d.uuid IN (
    SELECT m.dataset_uuid FROM job_versions_io_mapping m WHERE m.job_version_uuid = ${versionUuid} AND m.io_type = '${ioType}'
  )
)`;

const FIND_IO = sql`
  SELECT ${ioOf('j.current_version_uuid', 'INPUT')} AS inputs, ${ioOf('j.current_version_uuid', 'OUTPUT')} AS outputs
  FROM jobs j WHERE j.uuid = :uuid`;

const LATEST_RUNS = 10;

/** Finds a job with its latest runs and the datasets of its current version. */
export async function findJobWithRuns(db: Queryable, namespace: string, name: string): Promise<Job | undefined> {
  const found = await findJob(db, namespace, name);
  if (!found) return undefined;
  const { uuid } = found;
  const [runs, io] = await Promise.all([findLatestRuns(db, uuid, LATEST_RUNS), FIND_IO.first(db, { uuid })]);
  const job = withRuns(found.job, runs);
  const inputs = io ? toDatasetIds(io, 'inputs') : [];
  const outputs = io ? toDatasetIds(io, 'outputs') : [];
  return { ...job, inputs: inputs.length > 0 ? inputs : job.inputs, outputs: outputs.length > 0 ? outputs : job.outputs };
}

export interface JobFilter {
  /** Leave it out for the jobs of all namespaces. */
  readonly namespace?: string | undefined;
  /** Only jobs whose current run has one of these states, and jobs without a run. */
  readonly lastRunStates?: readonly RunState[] | undefined;
}

const FILTERED = `
  FROM jobs_view j LEFT JOIN runs r ON r.uuid = j.current_run_uuid
  WHERE (:namespace::text IS NULL OR j.namespace_name = :namespace)
  AND (:states::text[] IS NULL OR r.uuid IS NULL OR COALESCE(r.current_run_state, 'NEW') = ANY (:states::text[]))`;
const LIST = sql`
  WITH page AS MATERIALIZED (
    SELECT j.* ${FILTERED} ORDER BY j.updated_at DESC, j.namespace_name, j.name LIMIT :limit OFFSET :offset
  ),
  tagged AS (
    SELECT m.job_uuid, array_agg(t.name ORDER BY t.name) AS tags
    FROM jobs_tag_mapping m INNER JOIN tags t ON t.uuid = m.tag_uuid
    WHERE m.job_uuid IN (SELECT uuid FROM page)
    GROUP BY m.job_uuid
  )
  SELECT j.*, tagged.tags, ${latestFacets('job_facets f WHERE f.run_uuid = v.latest_run_uuid')} AS facets
  FROM page j
  LEFT JOIN job_versions v ON v.uuid = j.current_version_uuid
  LEFT JOIN tagged ON tagged.job_uuid = j.uuid
  ORDER BY j.updated_at DESC, j.namespace_name, j.name`;
const COUNT = sql`SELECT count(*) ${FILTERED}`;

const toBindings = ({ namespace, lastRunStates }: JobFilter) => ({
  namespace: namespace ?? null,
  states: lastRunStates && lastRunStates.length > 0 ? arrayLiteral(lastRunStates) : null,
});

/** Lists jobs with their current run and the runs before it, the last updated job first. */
export async function listJobs(db: Queryable, filter: JobFilter, limit: number, offset: number): Promise<Job[]> {
  const found = (await LIST.all(db, { ...toBindings(filter), limit, offset })).map(toFoundJob);
  const latest = await findLatestRunIds(db, found.map(({ uuid }) => uuid), LATEST_RUNS);
  const idsOf = ({ uuid, currentRunUuid }: FoundJob): Uuid[] =>
    currentRunUuid === null ? [] : [...new Set([currentRunUuid, ...latest.get(uuid)!])].slice(0, LATEST_RUNS);
  const runs = await findRuns(db, found.flatMap(idsOf));
  return found.map((item) => withRuns(item.job, idsOf(item).flatMap((id) => runs.get(id)?.run ?? [])));
}

export function countJobs(db: Queryable, filter: JobFilter = {}): Promise<number> {
  return COUNT.count(db, toBindings(filter));
}

const versions = (rest: string): Statement => sql`
  SELECT v.*, j.namespace_name AS job_namespace, j.name AS current_job_name,
    ${ioOf('v.uuid', 'INPUT')} AS inputs, ${ioOf('v.uuid', 'OUTPUT')} AS outputs
  FROM job_versions v INNER JOIN jobs_view j ON j.uuid = v.job_uuid
  WHERE j.namespace_name = :namespace AND j.name = :name ${rest}`;
const FIND_VERSION = versions('AND (v.version = :version OR v.uuid = :version) ORDER BY v.version <> :version LIMIT 1');
const LIST_VERSIONS = versions('ORDER BY v.created_at DESC, v.uuid LIMIT :limit OFFSET :offset');

async function toJobVersions(db: Queryable, rows: readonly Row[]): Promise<JobVersion[]> {
  const runs = await findRuns(db, rows.flatMap((row) => row['latest_run_uuid'] ?? []));
  return rows.map((row) => {
    const namespace = text(row, 'job_namespace');
    const name = text(row, 'current_job_name');
    const version = text(row, 'version');
    return {
      id: { namespace, name, version },
      name,
      createdAt: instant(row, 'created_at'),
      version,
      namespace,
      location: toLocation(row, 'location'),
      inputs: toDatasetIds(row, 'inputs'),
      outputs: toDatasetIds(row, 'outputs'),
      latestRun: runs.get(row['latest_run_uuid'] ?? '')?.run ?? null,
    };
  });
}

/** Finds a version of a job by its version or by the id that `currentVersion` of the job shows. */
export async function findJobVersion(db: Queryable, namespace: string, name: string, version: Uuid): Promise<JobVersion | undefined> {
  return (await toJobVersions(db, await FIND_VERSION.all(db, { namespace, name, version })))[0];
}

/** Lists the versions of a job, the newest one first. */
export async function listJobVersions(
  db: Queryable,
  namespace: string,
  name: string,
  limit: number,
  offset: number,
): Promise<JobVersion[]> {
  return toJobVersions(db, await LIST_VERSIONS.all(db, { namespace, name, limit, offset }));
}
