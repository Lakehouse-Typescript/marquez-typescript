import type { Database, Queryable, Row } from '../db/driver.ts';
import { transactionWithRetry } from '../db/retry.ts';
import { ensureSources, touchSources } from '../store/sources.ts';
import type { UsedSource } from '../store/sources.ts';
import { findVersionDatasets, lockDatasets, publishDataset, setCurrentOutputs, writeColumnLineage, writeDatasets } from '../store/dataset-writer.ts';
import type { ColumnLineageWrite, DatasetWrite, Transformation, WriteContext, WrittenDataset } from '../store/dataset-writer.ts';
import { insertEvent } from '../store/events.ts';
import { insertDatasetFacets, insertJobFacets, insertRunFacets } from '../store/facets.ts';
import {
  findNewerJob,
  findRunIo,
  jobVersionExists,
  linkRunToJobVersion,
  restoreLatestRun,
  retireJobDatasets,
  setCurrentJobVersion,
  upsertJob,
  upsertJobVersion,
  versionOfJob,
} from '../store/job-writer.ts';
import type { IoType, JobDatasetRef } from '../store/job-writer.ts';
import { ensureNamespaces } from '../store/namespaces.ts';
import { text } from '../store/rows.ts';
import { addRunInputs, ensureRunArgs, findJobOfRun, isDone, recordRunState, recordStart, upsertRun } from '../store/runs.ts';
import type { RunState, RunUpsert } from '../store/runs.ts';
import { utf8 } from '../util/hash.ts';
import { isJsonObject } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { formatNamespaceName, namespaceName, nonBlank, parentJobName, parentRunUuid, uniqueDatasetIds } from '../util/names.ts';
import type { DatasetId } from '../util/names.ts';
import { formatShortTime, instantFromPostgres, now, parseEventTime, toInstant } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import { isUri, toAsciiUri } from '../util/uri.ts';
import { nameBasedUuid, nameUuidFromBytes, parseUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';
import { isEndOfStreamWithoutDatasets, isStreamingJob } from './event.ts';
import type { ColumnLineageOutput, EventDataset, EventJob, JobEvent, OpenLineageEvent, ParentRunFacet, RunEvent } from './event.ts';

const DEFAULT_SOURCE = 'default';
const SOURCE_TYPE = 'POSTGRESQL';

/** The id of a run. An id that is not a UUID is turned into one. */
export function runUuidOf(runId: string): Uuid {
  try {
    return parseUuid(runId);
  } catch {
    return nameUuidFromBytes(utf8(runId));
  }
}

export function runStateOf(eventType: string | null): RunState {
  switch (eventType?.toLowerCase()) {
    case 'complete':
      return 'COMPLETED';
    case 'abort':
      return 'ABORTED';
    case 'fail':
      return 'FAILED';
    default:
      return 'RUNNING';
  }
}

function connectionUrl(uri: string | null): string {
  if (uri === null) return '';
  if (isUri(uri)) return toAsciiUri(uri);
  return isUri(`http://${uri}`) ? toAsciiUri(`http://${uri}`) : uri;
}

interface EventDatasetWrite extends DatasetWrite {
  readonly dataset: EventDataset;
}

function toDatasetWrite(dataset: EventDataset, isInput: boolean): EventDatasetWrite {
  const { facets } = dataset;
  const version = facets?.['version'];
  const pin = isInput && isJsonObject(version) ? version['datasetVersion'] : null;
  return {
    dataset,
    isInput,
    inputVersion: typeof pin === 'string' && pin.trim() !== '' ? pin : null,
    rawNamespace: dataset.namespace,
    namespace: formatNamespaceName(dataset.namespace),
    name: dataset.name,
    sourceName: facets?.dataSource?.name ?? DEFAULT_SOURCE,
    description: facets?.documentation?.description ?? null,
    lifecycleState: facets?.lifecycleStateChange?.lifecycleStateChange ?? '',
    fields: facets?.schema?.fields?.map(({ name, type, description }) => ({ name, type, description })) ?? null,
    aliases: facets?.symlinks?.identifiers?.map(({ namespace, name, type }) => ({ namespace, name, type })) ?? [],
  };
}

function sourcesOf(datasets: readonly EventDatasetWrite[]): Map<string, UsedSource> {
  const sources = new Map<string, UsedSource>();
  for (const { dataset, sourceName } of datasets) {
    const facet = dataset.facets?.dataSource;
    const url = facet && facet.name !== null ? connectionUrl(facet.uri) : (sources.get(sourceName)?.connectionUrl ?? null);
    sources.set(sourceName, { name: sourceName, type: SOURCE_TYPE, connectionUrl: url });
  }
  return sources;
}

function datasetIds(datasets: readonly EventDataset[] | null): DatasetId[] {
  return uniqueDatasetIds((datasets ?? []).map(({ namespace, name }) => ({ namespace: namespaceName(namespace), name: nonBlank(name) })));
}

function runArgsOf(event: RunEvent): Record<string, string> {
  const args: Record<string, string> = {};
  const { nominalTime, parent } = event.run.facets ?? {};
  if (nominalTime) {
    args['nominal_start_time'] = formatShortTime(parseEventTime(nominalTime.nominalStartTime)!);
    if (nominalTime.nominalEndTime !== null) {
      args['nominal_end_time'] = formatShortTime(parseEventTime(nominalTime.nominalEndTime)!);
    }
  }
  if (parent) {
    args['run_id'] = parent.run.runId;
    args['name'] = parent.job.name;
    args['namespace'] = parent.job.namespace;
  }
  return args;
}

/** What an event needs that other events share: rows that are created once and then only read. */
interface Shared extends WriteContext {
  readonly namespace: string;
  readonly sources: ReadonlyMap<string, UsedSource>;
}

async function prepare(
  db: Queryable,
  jobNamespace: string,
  datasets: readonly EventDatasetWrite[],
  at: Instant,
  runUuid: Uuid | null,
): Promise<Shared> {
  const namespace = formatNamespaceName(jobNamespace);
  const sources = sourcesOf(datasets);
  const namespaces = await ensureNamespaces(
    db,
    [
      namespace,
      ...datasets.flatMap((dataset) => [
        dataset.rawNamespace,
        dataset.namespace,
        ...dataset.aliases.map((alias) => alias.namespace),
      ]),
    ],
    at,
  );
  const sourceUuids = sources.size === 0 ? new Map<string, Uuid>() : await ensureSources(db, sources, at);
  const namespaceUuids = new Map([...namespaces].map(([name, row]) => [name, text(row, 'uuid')]));
  return { at, runUuid, namespace, sources, namespaceUuids, sourceUuids };
}

interface JobContext {
  readonly namespaceUuid: Uuid;
  readonly namespaceName: string;
  readonly at: Instant;
}

function jobLocation(job: EventJob): string | null {
  return job.facets?.sourceCodeLocation?.url ?? null;
}

function nominalTimesOf(event: RunEvent): Pick<RunUpsert, 'nominalStartTime' | 'nominalEndTime'> {
  const { nominalStartTime, nominalEndTime } = event.run.facets?.nominalTime ?? { nominalStartTime: null, nominalEndTime: null };
  return {
    nominalStartTime: nominalStartTime === null ? null : toInstant(nominalStartTime),
    nominalEndTime: nominalEndTime === null ? null : toInstant(nominalEndTime),
  };
}

/** Finds the job of the parent run, or creates both when the parent run is not known. */
async function ensureParentJob(
  tx: Queryable,
  event: RunEvent,
  facet: ParentRunFacet,
  parentUuid: Uuid,
  context: JobContext,
): Promise<Row> {
  const { job } = event;
  const name = facet.job.name === job.name ? parentJobName(facet.job.name) : facet.job.name;
  let runUuid = parentUuid;
  const known = await findJobOfRun(tx, parentUuid);
  if (known) {
    if (known['namespace_name'] === facet.job.namespace && known['name'] === name) return known;
    // Another job already has a run with this id, so the parent run gets an id of its own.
    runUuid = nameBasedUuid(facet.job.namespace, name, parentUuid);
  }
  const { at } = context;
  const parent = await upsertJob(tx, {
    type: isStreamingJob(job) ? 'STREAM' : 'BATCH',
    now: at,
    namespaceUuid: context.namespaceUuid,
    namespaceName: context.namespaceName,
    name,
    description: null,
    location: jobLocation(job),
    inputs: [],
    currentRunUuid: runUuid,
  });
  const state = event.eventType === null ? null : runStateOf(event.eventType);
  await upsertRun(tx, {
    uuid: runUuid,
    parentRunUuid: null,
    externalId: facet.run.runId,
    now: at,
    jobUuid: text(parent, 'uuid'),
    runArgsUuid: await ensureRunArgs(tx, {}, at),
    ...nominalTimesOf(event),
    state,
    namespaceName: context.namespaceName,
    jobName: text(parent, 'name'),
    location: parent['current_location'] ?? null,
  });
  if (state !== null) await recordRunState(tx, runUuid, state, at);
  return parent;
}

async function writeJob(
  tx: Queryable,
  job: EventJob,
  inputs: readonly EventDataset[] | null,
  runUuid: Uuid | null,
  parent: Row | null,
  context: JobContext,
): Promise<Row> {
  const prefix = parent && `${text(parent, 'name')}.`;
  return upsertJob(tx, {
    ...(parent ? { parentJobUuid: text(parent, 'uuid') } : {}),
    type: isStreamingJob(job) ? 'STREAM' : 'BATCH',
    now: context.at,
    namespaceUuid: context.namespaceUuid,
    namespaceName: context.namespaceName,
    name: prefix && job.name.startsWith(prefix) ? job.name.slice(prefix.length) : job.name,
    description: job.facets?.documentation?.description ?? null,
    location: jobLocation(job),
    inputs: datasetIds(inputs),
    currentRunUuid: parent ? (parent['current_run_uuid'] ?? null) : runUuid,
  });
}

/** How a field is made from an input: said once for the field, or by newer producers for each of its inputs. */
function transformationOf(column: ColumnLineageOutput, transformations: unknown): Transformation {
  const all = (Array.isArray(transformations) ? transformations : []).filter(isJsonObject);
  const { type, subtype, description, masking } = all.find((one) => one['type'] === 'DIRECT') ?? all[0] ?? {};
  const text = (value: Json | undefined): string | null => (typeof value === 'string' && value !== '' ? value : null);
  return {
    transformationType: column.transformationType ?? (masking === true ? 'MASKED' : (text(subtype) ?? text(type))),
    transformationDescription: column.transformationDescription ?? text(description),
  };
}

function columnLineageOf(written: readonly WrittenDataset<EventDatasetWrite>[]): ColumnLineageWrite[] {
  return written.flatMap(({ write, versionUuid, fieldUuids }) => {
    const columns = write.isInput ? null : write.dataset.facets?.columnLineage?.fields;
    return Object.entries(columns ?? {}).flatMap(([name, column]): ColumnLineageWrite[] => {
      const fieldUuid = fieldUuids.get(name);
      if (column === null || fieldUuid === undefined) return [];
      return [
        {
          versionUuid,
          fieldUuid,
          inputs: (column.inputFields ?? [])
            .filter((input) => input !== null)
            .map(({ namespace, name, field, transformations }) => ({ namespace, name, field, ...transformationOf(column, transformations) })),
        },
      ];
    });
  });
}

async function writeEventDatasets(
  tx: Queryable,
  datasets: readonly EventDatasetWrite[],
  shared: Shared,
  eventType: string | null,
): Promise<WrittenDataset<EventDatasetWrite>[]> {
  if (datasets.length === 0) return [];
  const { at, runUuid } = shared;
  const written = await writeDatasets(tx, datasets, shared);
  const inputs = written.filter(({ write }) => write.isInput);
  if (runUuid !== null) {
    await addRunInputs(tx, runUuid, [...new Set(inputs.map((input) => input.versionUuid))]);
    const reported = written.filter(({ write }) => !write.isInput && write.dataset.facets?.columnLineage != null);
    await writeColumnLineage(tx, runUuid, reported.map(item => item.versionUuid), columnLineageOf(reported), at);
  }
  await insertDatasetFacets(
    tx,
    written.flatMap(({ write: { dataset, isInput }, uuid: datasetUuid, versionUuid, reference }) => [
      { datasetUuid, versionUuid, facets: dataset.facets, reference },
      isInput
        ? { datasetUuid, versionUuid, type: 'INPUT' as const, facets: dataset.inputFacets }
        : { datasetUuid, versionUuid, type: 'OUTPUT' as const, facets: dataset.outputFacets },
    ]),
    { runUuid, time: at, type: eventType },
  );
  return written;
}

/** Links a run that ended, or a streaming job that is running, to the version of its job. */
async function writeJobVersion(tx: Queryable, event: RunEvent, job: Row, runUuid: Uuid, at: Instant, current: boolean): Promise<void> {
  const isStreaming = isStreamingJob(event.job);
  if (isStreaming ? isEndOfStreamWithoutDatasets(event) : !isDone(runStateOf(event.eventType))) return;
  const io = await findRunIo(tx, runUuid);
  const version = versionOfJob(job, io);
  if (isStreaming && (await jobVersionExists(tx, version))) return;
  const row = await upsertJobVersion(tx, job, version, io, at, current);
  const versionUuid = text(row, 'uuid');
  await linkRunToJobVersion(tx, runUuid, versionUuid, at, current);
  if (current) await setCurrentJobVersion(tx, text(job, 'uuid'), versionUuid, at);
}

async function writeRunEvent(tx: Queryable, event: RunEvent, datasets: readonly EventDatasetWrite[], shared: Shared, runUuid: Uuid): Promise<void> {
  const { at } = shared;
  const context: JobContext = { at, namespaceName: shared.namespace, namespaceUuid: shared.namespaceUuids.get(shared.namespace)! };
  const parentFacet = event.run.facets?.parent ?? null;
  const parentUuid = parentFacet && parentRunUuid(parentFacet.job.namespace, parentFacet.job.name, parentFacet.run.runId);
  const parentJob = parentFacet && (await ensureParentJob(tx, event, parentFacet, parentUuid!, context));
  const newer = !parentJob && await findNewerJob(tx, context.namespaceUuid, event.job.name, at);
  const job = newer
    ? { ...newer, current_location: jobLocation(event.job) }
    : await writeJob(tx, event.job, event.inputs, runUuid, parentJob, context);
  const jobUuid = text(job, 'uuid');

  const state = event.eventType === null ? null : runStateOf(event.eventType);
  const currentTransition = await upsertRun(tx, {
    uuid: runUuid,
    parentRunUuid: parentUuid,
    externalId: event.run.runId,
    now: at,
    jobUuid,
    runArgsUuid: await ensureRunArgs(tx, runArgsOf(event), at),
    ...nominalTimesOf(event),
    state,
    namespaceName: shared.namespace,
    jobName: text(job, 'name'),
    location: job['current_location'] ?? null,
  });
  await insertRunFacets(tx, event.run.facets, { runUuid, eventTime: at, eventType: event.eventType });
  if (event.eventType?.toLowerCase() === 'start') await recordStart(tx, runUuid, at);
  else if (state !== null) await recordRunState(tx, runUuid, state, at);
  await insertJobFacets(tx, event.job.facets, { jobUuid, runUuid, jobVersionUuid: null, eventTime: at, eventType: event.eventType });

  // A transition can be the latest for its run while another run already owns the job.
  const latestRun = !newer && (job['current_run_uuid'] !== runUuid || await restoreLatestRun(tx, jobUuid, runUuid));
  const publish = currentTransition && latestRun;
  const isCurrent = publish && event.eventType !== null && (state === 'COMPLETED' || isStreamingJob(event.job));
  if (datasets.length > 0 || isCurrent) await lockDatasets(tx, datasets, shared);
  const written = await writeEventDatasets(tx, datasets, publish ? shared : { ...shared, historical: true }, event.eventType);
  if (!currentTransition) return;
  if (publish && !isEndOfStreamWithoutDatasets(event)) {
    const unused: IoType[] = [];
    if (!event.inputs?.length) unused.push('INPUT');
    if (!event.outputs?.length) unused.push('OUTPUT');
    await retireJobDatasets(tx, jobUuid, unused);
  }
  await writeJobVersion(tx, event, job, runUuid, at, publish);
  // The versions that a run wrote become the current ones when it completes. A stream does not wait for that.
  if (isCurrent) {
    const latest = new Map(written.filter(({ write }) => !write.isInput).map(({ uuid, versionUuid }) => [uuid, versionUuid]));
    await setCurrentOutputs(tx, runUuid, [...latest.values()], at, now());
  }
}

async function writeJobEvent(tx: Queryable, event: JobEvent, datasets: readonly EventDatasetWrite[], shared: Shared): Promise<void> {
  const { at } = shared;
  const context: JobContext = { at, namespaceName: shared.namespace, namespaceUuid: shared.namespaceUuids.get(shared.namespace)! };
  const job = await writeJob(tx, event.job, [], null, null, context);
  if (datasets.length > 0) await lockDatasets(tx, datasets, shared);
  const written = await writeEventDatasets(tx, datasets, shared, null);
  const versions = await findVersionDatasets(tx, written.map(({ versionUuid }) => versionUuid));
  const refs = (isInput: boolean): JobDatasetRef[] =>
    written.filter(({ write }) => write.isInput === isInput).map(({ versionUuid }) => versions.get(versionUuid)!);
  const io = { inputs: refs(true), outputs: refs(false) };
  const createdAt = instantFromPostgres(text(job, 'created_at'));
  const version = await upsertJobVersion(tx, job, versionOfJob(job, io), io, createdAt);
  const versionUuid = text(version, 'uuid');
  await setCurrentJobVersion(tx, text(job, 'uuid'), versionUuid, createdAt);
  await insertJobFacets(tx, event.job.facets, {
    jobUuid: text(job, 'uuid'),
    runUuid: null,
    jobVersionUuid: versionUuid,
    eventTime: at,
    eventType: null,
  });
}

/** Updates jobs, runs and datasets with what an event says. All changes of an event become visible together. */
export async function updateModel(db: Database, received: OpenLineageEvent): Promise<void> {
  const { kind, event } = received;
  const at = toInstant(event.eventTime);
  if (kind === 'dataset') {
    const datasets = [toDatasetWrite(received.event.dataset, false)];
    const shared = await prepare(db, received.event.dataset.namespace, datasets, at, null);
    await transactionWithRetry(db, async (tx) => {
      const [written] = await writeEventDatasets(tx, datasets, shared, null);
      await publishDataset(tx, written!, at, now());
      await touchSources(tx, shared.sources, at);
    });
    return;
  }
  const { job, inputs, outputs } = received.event;
  const datasets = [
    ...(inputs ?? []).map((dataset) => toDatasetWrite(dataset, true)),
    ...(outputs ?? []).map((dataset) => toDatasetWrite(dataset, false)),
  ];
  const runUuid = kind === 'run' ? runUuidOf(received.event.run.runId) : null;
  const shared = await prepare(db, job.namespace, datasets, at, runUuid);
  await transactionWithRetry(db, async (tx) => {
    if (kind === 'run') await writeRunEvent(tx, received.event, datasets, shared, runUuid!);
    else await writeJobEvent(tx, received.event, datasets, shared);
    if (shared.sources.size > 0) await touchSources(tx, shared.sources, at);
  });
}

/** Stores an event and applies it. The event is kept even when it cannot be applied. */
export async function ingest(db: Database, received: OpenLineageEvent): Promise<void> {
  const runUuid = received.kind === 'run' ? runUuidOf(received.event.run.runId) : null;
  const [model, stored] = await Promise.allSettled([updateModel(db, received), insertEvent(db, received, runUuid)]);
  if (model.status === 'rejected') throw model.reason;
  if (stored.status === 'rejected') throw stored.reason;
}
