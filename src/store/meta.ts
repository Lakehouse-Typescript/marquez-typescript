import type { Database, Queryable } from '../db/driver.ts';
import { transactionWithRetry } from '../db/retry.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import type { Dataset, DatasetType, Field, Job, JobType, Run } from '../model.ts';
import { datasetVersionFor } from '../util/names.ts';
import type { DatasetId } from '../util/names.ts';
import { now } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import { randomUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';
import { findDataset, findDatasetRow, toFields } from './dataset-reader.ts';
import {
  addVersionFields, ensureSchemaVersions, ensureSymlinks, setCurrentVersions, touchOutputs, upsertFields, upsertVersions, versionFields,
} from './dataset-writer.ts';
import { findJobRow, findJobWithRuns } from './job-reader.ts';
import { findRunIo, linkRunToJobVersion, setCurrentJobVersion, upsertJob, upsertJobVersion, versionOfJob } from './job-writer.ts';
import { ensureNamespace } from './namespaces.ts';
import { jsonObjects, text, textOrNull } from './rows.ts';
import { findRun } from './run-reader.ts';
import { addRunInputs, ensureRunArgs, isDone, recordRunState, setRunState, upsertRun } from './runs.ts';
import type { RunState } from './runs.ts';
import { ensureSources, touchSources } from './sources.ts';
import { tagDataset, tagFields } from './tags.ts';

/** What a client says about a dataset. */
export interface DatasetMeta {
  readonly type: DatasetType;
  readonly physicalName: string;
  readonly sourceName: string;
  readonly fields: readonly Field[];
  readonly tags: readonly string[];
  readonly description: string | null;
  /** The run that writes the dataset. */
  readonly runId: Uuid | null;
  /** Only for datasets of type `STREAM`. */
  readonly schemaLocation: string | null;
}

/** What a client says about a job. */
export interface JobMeta {
  readonly type: JobType;
  readonly inputs: readonly DatasetId[];
  readonly outputs: readonly DatasetId[];
  readonly location: string | null;
  readonly description: string | null;
  /** The run that has these inputs and outputs. */
  readonly runId: Uuid | null;
}

/** What a client says about a run. */
export interface RunMeta {
  readonly id: Uuid | null;
  readonly nominalStartTime: Instant | null;
  readonly nominalEndTime: Instant | null;
  readonly args: Readonly<Record<string, string>>;
}

const UPSERT_DATASET = sql`
  INSERT INTO datasets (
    uuid, type, created_at, updated_at, last_modified_at, namespace_uuid, namespace_name, source_uuid, source_name, name, physical_name, description
  )
  VALUES (
    :uuid, :type, :now, :now, :now, :namespaceUuid, :namespace, :sourceUuid, :sourceName, :name, :physicalName, :description
  )
  ON CONFLICT (uuid) DO UPDATE SET
    type = EXCLUDED.type,
    updated_at = EXCLUDED.updated_at,
    last_modified_at = EXCLUDED.last_modified_at,
    physical_name = EXCLUDED.physical_name,
    description = COALESCE(EXCLUDED.description, datasets.description),
    is_deleted = datasets.is_deleted AND EXCLUDED.description IS NULL,
    is_hidden = false
  RETURNING *`;
// A location is unique in the table. Where another version has it, the id of the version makes it unique as a fragment.
const INSERT_STREAM_VERSION = sql`
  INSERT INTO stream_versions (dataset_version_uuid, schema_location)
  SELECT :versionUuid, CASE
    WHEN EXISTS (SELECT 1 FROM stream_versions WHERE schema_location = :schemaLocation AND dataset_version_uuid <> :versionUuid)
    THEN :schemaLocation || '#' || :versionUuid
    ELSE :schemaLocation
  END
  ON CONFLICT (dataset_version_uuid) DO NOTHING`;

/** Creates or updates a dataset. Every call that changes something makes a new version. */
export async function putDataset(db: Database, id: DatasetId, meta: DatasetMeta): Promise<Dataset> {
  const at = now();
  const namespaceUuid = text(await ensureNamespace(db, id.namespace, at), 'uuid');
  const sources = new Map([[meta.sourceName, { name: meta.sourceName, type: 'POSTGRES', connectionUrl: null }]]);
  const sourceUuid = (await ensureSources(db, sources, at)).get(meta.sourceName)!;
  return transactionWithRetry(db, async (tx) => {
    const [datasetUuid] = (await ensureSymlinks(tx, [{ namespaceUuid, name: id.name }], at)).values() as Iterable<Uuid> as [Uuid];
    const row = (await UPSERT_DATASET.first(tx, {
      uuid: datasetUuid,
      type: meta.type,
      now: at,
      namespaceUuid,
      namespace: id.namespace,
      sourceUuid,
      sourceName: meta.sourceName,
      name: id.name,
      physicalName: meta.physicalName,
      description: meta.description,
    }))!;
    await tagDataset(tx, datasetUuid, meta.tags, at);
    const fieldUuids = await upsertFields(tx, meta.fields.map((field) => ({ ...field, datasetUuid })), at);
    await tagFields(tx, meta.fields.flatMap((field, i) => field.tags.map((tag) => [fieldUuids[i]!, tag] as const)), at);
    const [schemaVersionUuid] = await ensureSchemaVersions(
      tx,
      [{ datasetUuid, namespace: text(row, 'namespace_name'), name: text(row, 'name'), fields: meta.fields, fieldUuids }],
      at,
    );
    const [versionUuid] = (await upsertVersions(
      tx,
      [
        {
          datasetUuid,
          version: datasetVersionFor({
            ...id,
            sourceName: meta.sourceName,
            physicalName: meta.physicalName,
            schemaLocation: meta.schemaLocation,
            lifecycleState: null,
            fields: meta.fields,
            runId: meta.type === 'STREAM' ? null : meta.runId,
          }),
          schemaVersionUuid: schemaVersionUuid!,
          runUuid: meta.runId,
          fields: versionFields(meta.fields),
          ...id,
          lifecycleState: null,
        },
      ],
      at,
    )) as [Uuid];
    if (meta.type === 'STREAM') await INSERT_STREAM_VERSION.run(tx, { versionUuid, schemaLocation: meta.schemaLocation });
    await addVersionFields(tx, fieldUuids.map((field) => [versionUuid, field] as const));
    await setCurrentVersions(tx, [{ datasetUuid, versionUuid }], at);
    await touchSources(tx, sources, at);
    return (await findDataset(tx, id.namespace, id.name))!;
  });
}

const HIDE_DATASET = sql`
  UPDATE datasets SET is_hidden = true
  WHERE namespace_uuid = (SELECT uuid FROM namespaces WHERE name = :namespace) AND name = :name RETURNING uuid`;

/**
 * Hides a dataset until an event or a client writes to it again.
 * Returns false for an alias, which is only another name of a dataset.
 */
export async function hideDataset(db: Queryable, { namespace, name }: DatasetId): Promise<boolean> {
  return (await HIDE_DATASET.first(db, { namespace, name })) !== undefined;
}

const HIDE_JOB = sql`UPDATE jobs SET is_hidden = true WHERE uuid = :uuid`;

/** Hides a job until an event or a client writes to it again. */
export async function hideJob(db: Queryable, uuid: Uuid): Promise<void> {
  await HIDE_JOB.run(db, { uuid });
}

const HIDE_ALL_IN_NAMESPACE = [
  sql`UPDATE datasets SET is_hidden = true WHERE namespace_uuid = (SELECT uuid FROM namespaces WHERE name = :namespace)`,
  sql`UPDATE jobs SET is_hidden = true WHERE namespace_uuid = (SELECT uuid FROM namespaces WHERE name = :namespace)`,
  sql`UPDATE namespaces SET is_hidden = true WHERE name = :namespace`,
];

/** Hides a namespace with its datasets and jobs. */
export async function hideNamespace(db: Database, namespace: string): Promise<void> {
  await transactionWithRetry(db, async (tx) => {
    for (const statement of HIDE_ALL_IN_NAMESPACE) await statement.run(tx, { namespace });
  });
}

const CURRENT_VERSIONS = sql`
  SELECT DISTINCT d.current_version_uuid AS uuid
  FROM unnest(:namespaces::text[], :names::text[]) AS w (namespace, name)
  INNER JOIN namespaces n ON n.name = w.namespace
  INNER JOIN dataset_symlinks l ON l.namespace_uuid = n.uuid AND l.name = w.name
  INNER JOIN datasets d ON d.uuid = l.dataset_uuid
  WHERE d.is_hidden IS FALSE AND d.current_version_uuid IS NOT NULL`;

/** Records that a run reads the current versions of the datasets. */
async function readDatasets(db: Queryable, runUuid: Uuid, inputs: readonly DatasetId[]): Promise<void> {
  if (inputs.length === 0) return;
  const versions = await CURRENT_VERSIONS.all(db, {
    namespaces: arrayLiteral(inputs.map((input) => input.namespace)),
    names: arrayLiteral(inputs.map((input) => input.name)),
  });
  await addRunInputs(db, runUuid, versions.map((row) => text(row, 'uuid')));
}

const VERSION_FIELDS = sql`SELECT fields FROM dataset_versions WHERE uuid = :uuid`;

/** Adds a version by this run to each dataset. */
async function writeOutputs(db: Queryable, runUuid: Uuid, outputs: readonly DatasetId[], at: Instant): Promise<void> {
  for (const { namespace, name } of outputs) {
    const row = await findDatasetRow(db, namespace, name);
    if (!row) continue;
    const current = await VERSION_FIELDS.first(db, { uuid: textOrNull(row, 'current_version_uuid') });
    const fields = current ? toFields(current, 'fields') : [];
    await upsertVersions(
      db,
      [
        {
          datasetUuid: text(row, 'uuid'),
          version: datasetVersionFor({
            namespace,
            name,
            sourceName: text(row, 'source_name'),
            physicalName: text(row, 'physical_name'),
            lifecycleState: null,
            fields,
            runId: runUuid,
          }),
          schemaVersionUuid: null,
          runUuid,
          fields: versionFields(fields),
          namespace,
          name,
          lifecycleState: null,
        },
      ],
      at,
    );
  }
}

const SET_JOB_OF_RUN = sql`UPDATE runs SET job_name = :name, namespace_name = :namespace WHERE uuid = :runUuid`;

/** Creates or updates a job, and with a run also the datasets of that run. */
export async function putJob(db: Database, id: DatasetId, meta: JobMeta): Promise<Job> {
  const at = now();
  const namespaceUuid = text(await ensureNamespace(db, id.namespace, at), 'uuid');
  return transactionWithRetry(db, async (tx) => {
    const row = await upsertJob(tx, {
      type: meta.type,
      now: at,
      namespaceUuid,
      namespaceName: id.namespace,
      name: id.name,
      description: meta.description,
      location: meta.location,
      inputs: meta.inputs,
      currentRunUuid: meta.runId,
    });
    const namespace = text(row, 'namespace_name');
    const name = text(row, 'name');
    if (meta.runId !== null) {
      await SET_JOB_OF_RUN.run(tx, { runUuid: meta.runId, namespace, name });
      await readDatasets(tx, meta.runId, meta.inputs);
      await writeOutputs(tx, meta.runId, meta.outputs, at);
    }
    return (await findJobWithRuns(tx, namespace, name))!;
  });
}

/** Creates a run of a job in the state `NEW`. The job has to exist. */
export async function createRun(db: Database, id: DatasetId, meta: RunMeta): Promise<Run> {
  const at = now();
  await ensureNamespace(db, id.namespace, at);
  return transactionWithRetry(db, async (tx) => {
    const job = (await findJobRow(tx, id.namespace, id.name))!;
    const runUuid = meta.id ?? randomUuid();
    await upsertRun(tx, {
      uuid: runUuid,
      parentRunUuid: null,
      externalId: null,
      now: at,
      jobUuid: text(job, 'uuid'),
      runArgsUuid: await ensureRunArgs(tx, meta.args, at),
      nominalStartTime: meta.nominalStartTime,
      nominalEndTime: meta.nominalEndTime,
      state: 'NEW',
      namespaceName: id.namespace,
      jobName: text(job, 'name'),
      location: textOrNull(job, 'current_location'),
    });
    const inputs = jsonObjects(job, 'current_inputs').map((input) => ({ namespace: String(input['namespace']), name: String(input['name']) }));
    await readDatasets(tx, runUuid, inputs);
    await recordRunState(tx, runUuid, 'NEW', at);
    return (await findRun(tx, runUuid))!.run;
  });
}

/** Moves a run to another state. A job gets its version when a run is done. */
export async function markRunAs(db: Database, runUuid: Uuid, state: RunState, at: Instant = now()): Promise<Run> {
  return transactionWithRetry(db, async (tx) => {
    const { namespace, jobName } = (await findRun(tx, runUuid))!;
    await setRunState(tx, runUuid, state, at);
    const job = isDone(state) ? await findJobRow(tx, namespace, jobName) : undefined;
    if (state === 'COMPLETED') await touchOutputs(tx, runUuid, at);
    if (job) {
      const io = await findRunIo(tx, runUuid);
      const version = await upsertJobVersion(tx, job, versionOfJob(job, io), io, at);
      await linkRunToJobVersion(tx, runUuid, text(version, 'uuid'), at);
      await setCurrentJobVersion(tx, text(job, 'uuid'), text(version, 'uuid'), at);
    }
    return (await findRun(tx, runUuid))!.run;
  });
}
