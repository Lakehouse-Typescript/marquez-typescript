// The migration steps that need more than a SQL script. Their versions, names and effects are the ones of the
// Marquez project, so both servers can work on the same database.
import { isJsonObject, parseJson } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { parentJobName, parentRunUuid } from '../util/names.ts';
import { nameBasedUuid, parseUuid, randomUuid } from '../util/uuid.ts';
import type { Session } from './driver.ts';
import { sql } from './sql.ts';

export interface CodeMigration {
  readonly version: string;
  readonly description: string;
  readonly script: string;
  readonly run: (session: Session) => Promise<void>;
}

const CHUNK_SIZE = 10_000;

const FIND_JOBS = sql`SELECT uuid, name, namespace_name FROM jobs`;
const SET_RUN_JOB = sql`UPDATE runs SET job_uuid = :uuid WHERE job_name = :name AND namespace_name = :namespace`;

async function updateRunsWithJobUuid(session: Session): Promise<void> {
  for (const job of await FIND_JOBS.all(session)) {
    await SET_RUN_JOB.run(session, { uuid: job.uuid, name: job.name, namespace: job.namespace_name });
  }
}

const FIND_AIRFLOW_PARENT_RUNS = sql`
  SELECT DISTINCT(run_uuid) AS run_uuid, e.parent_run_id, e.parent_job_name, e.parent_job_namespace
  FROM runs r
  LEFT JOIN LATERAL (
    SELECT run_uuid,
           event->'run'->'facets'->'parent'->'run'->>'runId' AS parent_run_id,
           event->'run'->'facets'->'parent'->'job'->>'name' AS parent_job_name,
           event->'run'->'facets'->'parent'->'job'->>'namespace' AS parent_job_namespace
    FROM lineage_events le
    WHERE le.run_uuid = r.uuid
      AND event->'run'->'facets'->'parent'->'run'->>'runId' IS NOT NULL
      AND event->'run'->'facets'->>'airflow_version' IS NOT NULL
  ) e ON e.run_uuid = r.uuid
  WHERE e.parent_run_id IS NOT NULL`;

const INSERT_PARENT_JOB = sql`
  INSERT INTO jobs (uuid, type, created_at, updated_at, namespace_uuid, name, description, namespace_name, current_location)
  SELECT :uuid, type, created_at, updated_at, namespace_uuid, :name, description, namespace_name, current_location
  FROM jobs
  WHERE namespace_name = :namespace AND name = :jobName
  ON CONFLICT (name, namespace_uuid) WHERE parent_job_uuid IS NULL
  DO UPDATE SET updated_at = EXCLUDED.updated_at
  RETURNING uuid`;

const INSERT_PARENT_RUN = sql`
  INSERT INTO runs (uuid, created_at, updated_at, current_run_state, external_id, namespace_name, job_name, job_uuid,
                    location, transitioned_at, started_at, ended_at)
  SELECT :parentRunUuid, created_at, updated_at, current_run_state, :externalRunId, :namespace, :jobName,
         :parentJobUuid, location, transitioned_at, started_at, ended_at
  FROM runs
  WHERE uuid = :runUuid
  ON CONFLICT (uuid) DO NOTHING`;

async function backfillAirflowParentRuns(session: Session): Promise<void> {
  for (const row of await FIND_AIRFLOW_PARENT_RUNS.all(session)) {
    const runId = row.parent_run_id!;
    const jobName = row.parent_job_name;
    if (jobName == null) continue;
    const dagName = parentJobName(jobName);
    let parentRun: string;
    try {
      parentRun = parseUuid(runId);
    } catch {
      parentRun = nameBasedUuid(dagName, runId);
    }
    const namespace = row.parent_job_namespace;
    const job = await INSERT_PARENT_JOB.first(session, { uuid: randomUuid(), name: dagName, namespace, jobName });
    if (!job) continue;
    await INSERT_PARENT_RUN.run(session, {
      parentRunUuid: parentRun,
      externalRunId: runId,
      namespace,
      jobName,
      parentJobUuid: job.uuid,
      runUuid: row.run_uuid,
    });
  }
}

const FIND_JOBS_WITH_PARENT_RUNS = sql`
  SELECT j.uuid AS job_uuid, p.parent
  FROM jobs j
  LEFT JOIN LATERAL (
    SELECT uuid AS run_uuid FROM runs
    WHERE job_name = j.name AND namespace_name = j.namespace_name
    ORDER BY transitioned_at DESC
    LIMIT 1
  ) r ON true
  LEFT JOIN LATERAL (
    SELECT event->'run'->'facets'->'parent' parent FROM lineage_events
    WHERE run_uuid = r.run_uuid
      AND event->'run'->'facets'->'parent' IS NOT NULL
    ORDER BY event_time DESC
    LIMIT 1
  ) p ON true
  WHERE p.parent IS NOT NULL`;
const FIND_JOB_OF_RUN = sql`SELECT job_uuid FROM runs WHERE uuid = :uuid AND job_uuid IS NOT NULL`;
const INSERT_JOB_WITH_PARENT = sql`
  INSERT INTO jobs (uuid, type, created_at, updated_at, namespace_uuid, name, description, current_version_uuid,
                    namespace_name, current_location, current_inputs, parent_job_uuid)
  SELECT :uuid, type, created_at, updated_at, namespace_uuid, name, description, current_version_uuid,
         namespace_name, current_location, current_inputs, :parentJobUuid
  FROM jobs
  WHERE uuid = :jobUuid
  ON CONFLICT (name, namespace_name, parent_job_uuid) DO NOTHING
  RETURNING uuid`;
const LINK_JOB = sql`UPDATE jobs SET symlink_target_uuid = :target WHERE uuid = :jobUuid`;

function text(value: Json | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parentRunOf(facet: string): string | undefined {
  const parent = parseJson(facet);
  if (!isJsonObject(parent) || !isJsonObject(parent.job) || !isJsonObject(parent.run)) return undefined;
  const namespace = text(parent.job.namespace);
  const name = text(parent.job.name);
  const runId = text(parent.run.runId);
  if (namespace === undefined || name === undefined || runId === undefined) return undefined;
  return parentRunUuid(namespace, name, runId);
}

async function backfillJobsWithParents(session: Session): Promise<void> {
  for (const row of await FIND_JOBS_WITH_PARENT_RUNS.all(session)) {
    const parentRun = parentRunOf(row.parent!);
    if (!parentRun) continue;
    const parentJob = await FIND_JOB_OF_RUN.first(session, { uuid: parentRun });
    if (!parentJob) continue;
    const created = await INSERT_JOB_WITH_PARENT.first(session, {
      uuid: randomUuid(),
      parentJobUuid: parentJob.job_uuid,
      jobUuid: row.job_uuid,
    });
    if (created) await LINK_JOB.run(session, { target: created.uuid, jobUuid: row.job_uuid });
  }
}

const datasetFacetsOf = (source: string): string => `
  WITH lineage_datasets AS (
      SELECT
          jsonb_array_elements(coalesce(le.event -> 'inputs', '[]'::jsonb)) AS dataset,
          'input' as dataset_type,
          le.run_uuid,
          le.event_time,
          le.event_type,
          le.created_at
      FROM ${source} le
      UNION ALL
      SELECT
          jsonb_array_elements(coalesce(le.event -> 'outputs', '[]'::jsonb)) AS dataset,
          'output' as dataset_type,
          le.run_uuid,
          le.event_time,
          le.event_type,
          le.created_at
      FROM ${source} le
  ),
  dataset_facets AS (
      SELECT
          jsonb_object_keys as facet_name,
          json_build_object(jsonb_object_keys, dataset -> 'facets' -> jsonb_object_keys)::jsonb as facet,
          dataset ->> 'name' as dataset_name,
          dataset ->> 'namespace' as dataset_namespace,
          ld.*
      FROM lineage_datasets ld, jsonb_object_keys(coalesce(dataset -> 'facets', '{}'::jsonb))
  )
  SELECT
      COALESCE(df.created_at, df.event_time) AS created_at,
      dataset_symlinks.dataset_uuid AS dataset_uuid,
      (
         CASE
         WHEN df.dataset_type = 'output' THEN output_version.uuid
         WHEN df.dataset_type = 'input' THEN rim.dataset_version_uuid
         END
      ) AS dataset_version_uuid,
      df.run_uuid AS run_uuid,
      df.event_time AS lineage_event_time,
      df.event_type::VARCHAR(64) AS lineage_event_type,
      (
          CASE
          WHEN lower(facet_name) IN ('documentation', 'schema', 'datasource', 'description', 'lifecyclestatechange', 'version', 'columnlineage', 'ownership') then 'DATASET'
          WHEN lower(facet_name) IN ('dataqualitymetrics', 'dataqualityassertions') then 'INPUT'
          WHEN lower(facet_name) = 'outputstatistics' then 'OUTPUT'
          ELSE 'UNKNOWN'
          END
      )::VARCHAR(64) AS type,
      df.facet_name::VARCHAR(255) AS name,
      df.facet AS facet
  FROM dataset_facets df
  INNER JOIN namespaces ON namespaces.name = dataset_namespace
  INNER JOIN dataset_symlinks ON dataset_symlinks.name = dataset_name AND dataset_symlinks.namespace_uuid = namespaces.uuid
  LEFT JOIN dataset_versions output_version ON dataset_symlinks.dataset_uuid = output_version.dataset_uuid AND output_version.run_uuid = df.run_uuid
  LEFT JOIN runs_input_mapping rim ON rim.run_uuid = df.run_uuid
  LEFT JOIN dataset_versions input_version ON input_version.uuid = rim.dataset_version_uuid AND input_version.dataset_uuid = dataset_symlinks.dataset_uuid`;

const runFacetsOf = (source: string): string => `
  SELECT
      COALESCE(le.created_at, le.event_time) AS created_at,
      le.run_uuid AS run_uuid,
      le.event_time AS lineage_event_time,
      le.event_type::VARCHAR(64) AS lineage_event_type,
      jsonb_object_keys::VARCHAR(255) as name,
      json_build_object(jsonb_object_keys, event -> 'run' -> 'facets' -> jsonb_object_keys)::jsonb as facet
  FROM ${source} le, jsonb_object_keys(coalesce(event -> 'run' -> 'facets', '{}'::jsonb))
  WHERE lower(jsonb_object_keys) != 'spark_unknown'`;

const jobFacetsOf = (source: string): string => `
  SELECT
      COALESCE(le.created_at, le.event_time) AS created_at,
      r.job_uuid AS job_uuid,
      le.run_uuid AS run_uuid,
      le.event_time AS lineage_event_time,
      le.event_type::VARCHAR(64) AS lineage_event_type,
      jsonb_object_keys::VARCHAR(255) as name,
      json_build_object(jsonb_object_keys, event -> 'job' -> 'facets' -> jsonb_object_keys)::jsonb as facet
  FROM ${source} le, runs r, jsonb_object_keys(coalesce(event -> 'job' -> 'facets', '{}'::jsonb))
  WHERE r.uuid = le.run_uuid`;

async function createFacetViews(session: Session): Promise<void> {
  await session.execute(`CREATE OR REPLACE VIEW dataset_facets_view AS ${datasetFacetsOf('lineage_events')}`);
  await session.execute(`CREATE OR REPLACE VIEW run_facets_view AS ${runFacetsOf('lineage_events')}`);
  await session.execute(`CREATE OR REPLACE VIEW job_facets_view AS ${jobFacetsOf('lineage_events')}`);
}

const HAS_EVENTS = sql`SELECT EXISTS (SELECT 1 FROM lineage_events)`;
const BACKFILL_FACETS = sql`
  WITH queued_runs AS (
      SELECT created_at, run_uuid
      FROM lineage_event_runs
      ORDER BY created_at DESC, run_uuid
      LIMIT :chunkSize
  ),
  processed_runs AS (
    DELETE FROM lineage_event_runs
    USING queued_runs qe
    WHERE lineage_event_runs.run_uuid = qe.run_uuid
    RETURNING lineage_event_runs.run_uuid
  ),
  events_chunk AS (
    SELECT e.*
    FROM lineage_events e
    WHERE run_uuid IN (SELECT run_uuid FROM processed_runs)
  ),
  insert_datasets AS (INSERT INTO dataset_facets ${datasetFacetsOf('events_chunk')}),
  insert_runs AS (INSERT INTO run_facets ${runFacetsOf('events_chunk')}),
  insert_jobs AS (INSERT INTO job_facets ${jobFacetsOf('events_chunk')})
  INSERT INTO facet_migration_lock
  SELECT events_chunk.created_at, events_chunk.run_uuid
  FROM events_chunk`;

async function backfillFacets(session: Session): Promise<void> {
  if (await HAS_EVENTS.exists(session)) {
    await session.execute(`
      DROP TABLE IF EXISTS pg_temp.lineage_event_runs;
      CREATE TEMP TABLE lineage_event_runs AS
      SELECT DISTINCT ON (run_uuid) run_uuid, COALESCE(created_at, event_time) AS created_at
      FROM lineage_events;
      CREATE INDEX ON lineage_event_runs (created_at DESC) INCLUDE (run_uuid)`);
    while ((await BACKFILL_FACETS.run(session, { chunkSize: CHUNK_SIZE })) > 0);
    await session.execute('DROP TABLE pg_temp.lineage_event_runs');
  } else {
    // Marks that no older event waits for its facets.
    await session.execute('INSERT INTO facet_migration_lock VALUES (NOW(), null)');
  }
  await session.execute(`
    DROP VIEW IF EXISTS run_facets_view;
    DROP VIEW IF EXISTS job_facets_view;
    DROP VIEW IF EXISTS dataset_facets_view;
    CREATE OR REPLACE VIEW run_facets_view AS SELECT * FROM run_facets;
    CREATE OR REPLACE VIEW job_facets_view AS SELECT * FROM job_facets;
    CREATE OR REPLACE VIEW dataset_facets_view AS SELECT * FROM dataset_facets`);
}

const JAVA_PACKAGE = 'marquez.db.migrations';

export const CODE_MIGRATIONS: readonly CodeMigration[] = [
  {
    version: '44.1',
    description: 'UpdateRunsWithJobUUID',
    script: `${JAVA_PACKAGE}.V44_1__UpdateRunsWithJobUUID`,
    run: updateRunsWithJobUuid,
  },
  {
    version: '44.2',
    description: 'BackfillAirflowParentRuns',
    script: `${JAVA_PACKAGE}.V44_2__BackfillAirflowParentRuns`,
    run: backfillAirflowParentRuns,
  },
  {
    version: '44.3',
    description: 'BackfillJobsWithParents',
    script: `${JAVA_PACKAGE}.V44_3_BackfillJobsWithParents`,
    run: backfillJobsWithParents,
  },
  {
    version: '56.1',
    description: 'CreateFacetViews',
    script: `${JAVA_PACKAGE}.V56_1__FacetViews`,
    run: createFacetViews,
  },
  {
    version: '57.2',
    description: 'BackFillFacets',
    script: `${JAVA_PACKAGE}.V57_1__BackfillFacets`,
    run: backfillFacets,
  },
  {
    version: '66.3',
    description: 'BackfillJobFacetsWithJobVersion',
    script: `${JAVA_PACKAGE}.V66_3_JobFacetsBackfillJobVersion`,
    run: (session) =>
      session.execute(
        'UPDATE job_facets SET job_version_uuid = r.job_version_uuid FROM runs r WHERE r.uuid = job_facets.run_uuid',
      ),
  },
  {
    version: '67.2',
    description: 'Back fill job_uuid and is_current_job_version in job_versions_io_mapping table',
    script: `${JAVA_PACKAGE}.V67_2_JobVersionsIOMappingBackfillJob`,
    run: (session) =>
      session.execute(`
        UPDATE job_versions_io_mapping
        SET
            job_uuid = j.uuid,
            job_symlink_target_uuid = j.symlink_target_uuid,
            is_current_job_version = (jv.uuid = j.current_version_uuid)::BOOLEAN,
            made_current_at = NOW()
        FROM job_versions jv
        INNER JOIN jobs_view j ON j.uuid = jv.job_uuid
        WHERE jv.uuid = job_versions_io_mapping.job_version_uuid`),
  },
];
