import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import type {
  DatasetNodeData, DatasetType, Edge, JobNodeData, JobType, Lineage, LineageNode, RunState, UpstreamRun, UpstreamRunLineage,
} from '../model.ts';
import { datasetNodeId, formatNodeId, jobNodeId } from '../node-id.ts';
import type { NodeId } from '../node-id.ts';
import { InvalidArgumentError } from '../util/errors.ts';
import { compareDatasetIds, compareText } from '../util/names.ts';
import type { DatasetId } from '../util/names.ts';
import type { Uuid } from '../util/uuid.ts';
import { toFields } from './dataset-reader.ts';
import { findJobRow, toLocation } from './job-reader.ts';
import { groupBy, instant, instantOrNull, list, text, textOrNull } from './rows.ts';
import { findRuns } from './run-reader.ts';

/** The datasets that the current version of a job reads and writes. */
interface JobIo {
  readonly jobUuid: Uuid;
  readonly targetUuid: Uuid | null;
  readonly inputs: Set<Uuid>;
  readonly outputs: Set<Uuid>;
}

// All jobs that are connected with the given one through datasets.
const CONNECTED = sql`
  WITH RECURSIVE io AS MATERIALIZED (
    SELECT job_uuid, job_symlink_target_uuid, dataset_uuid, io_type FROM job_versions_io_mapping WHERE is_current_job_version
  ),
  link (origin, destination) AS MATERIALIZED (
    SELECT job_uuid, dataset_uuid FROM io UNION ALL SELECT dataset_uuid, job_uuid FROM io
  ),
  reached (uuid) AS (
    SELECT job_uuid FROM io WHERE job_uuid = :jobUuid OR job_symlink_target_uuid = :jobUuid
    UNION
    SELECT link.destination FROM reached INNER JOIN link ON link.origin = reached.uuid
  )
  SELECT io.* FROM io WHERE io.job_uuid IN (SELECT uuid FROM reached)`;

/** Finds the jobs that are at most `depth` jobs away from the given one. */
async function findConnectedJobs(db: Queryable, jobUuid: Uuid, depth: number): Promise<JobIo[]> {
  const jobs = new Map<Uuid, JobIo>();
  const jobsOf = new Map<Uuid, Set<JobIo>>();
  for (const row of await CONNECTED.all(db, { jobUuid })) {
    const uuid = text(row, 'job_uuid');
    const dataset = text(row, 'dataset_uuid');
    let job = jobs.get(uuid);
    if (!job) {
      job = { jobUuid: uuid, targetUuid: textOrNull(row, 'job_symlink_target_uuid'), inputs: new Set(), outputs: new Set() };
      jobs.set(uuid, job);
    }
    (row['io_type'] === 'INPUT' ? job.inputs : job.outputs).add(dataset);
    const users = jobsOf.get(dataset);
    if (users) users.add(job);
    else jobsOf.set(dataset, new Set([job]));
  }
  const reached = new Set([...jobs.values()].filter((job) => job.jobUuid === jobUuid || job.targetUuid === jobUuid));
  const seen = new Set<Uuid>();
  let level = [...reached];
  for (let distance = 0; distance < depth && level.length > 0; distance++) {
    const next: JobIo[] = [];
    for (const dataset of level.flatMap((job) => [...job.inputs, ...job.outputs])) {
      if (seen.has(dataset)) continue;
      seen.add(dataset);
      for (const job of jobsOf.get(dataset)!) {
        if (reached.has(job)) continue;
        reached.add(job);
        next.push(job);
      }
    }
    level = next;
  }
  if (!jobs.has(jobUuid)) reached.add({ jobUuid, targetUuid: null, inputs: new Set(), outputs: new Set() });
  return [...reached];
}

const JOBS = sql`SELECT * FROM jobs_view WHERE uuid = ANY (:uuids::uuid[])`;

const TAGGED = `(
  SELECT array_agg(t.name ORDER BY t.name) FROM datasets_tag_mapping m INNER JOIN tags t ON t.uuid = m.tag_uuid
  WHERE m.dataset_uuid = d.uuid
) AS tags`;
const DATASET = `
  SELECT d.*, n.name AS shown_namespace, p.name AS shown_name, v.fields, v.lifecycle_state, ${TAGGED}
  FROM datasets d
  INNER JOIN dataset_symlinks p ON p.dataset_uuid = d.uuid AND p.is_primary
  INNER JOIN namespaces n ON n.uuid = p.namespace_uuid
  LEFT JOIN dataset_versions v ON v.uuid = d.current_version_uuid
  WHERE d.is_hidden IS FALSE`;
const DATASETS = sql`${DATASET} AND d.uuid = ANY (:uuids::uuid[])`;
const DATASET_BY_NAME = sql`${DATASET} AND d.uuid = (
    SELECT l.dataset_uuid FROM dataset_symlinks l INNER JOIN namespaces ln ON ln.uuid = l.namespace_uuid
    WHERE ln.name = :namespace AND l.name = :name
  )`;

const datasetIdOf = (row: Row): DatasetId => ({ namespace: text(row, 'shown_namespace'), name: text(row, 'shown_name') });

function toDatasetData(row: Row): DatasetNodeData {
  const id = datasetIdOf(row);
  return {
    id,
    type: text(row, 'type') as DatasetType,
    name: id.name,
    physicalName: text(row, 'physical_name'),
    createdAt: instant(row, 'created_at'),
    updatedAt: instant(row, 'updated_at'),
    namespace: id.namespace,
    sourceName: text(row, 'source_name'),
    fields: toFields(row, 'fields'),
    tags: list(row, 'tags'),
    lastModifiedAt: instantOrNull(row, 'last_modified_at'),
    description: textOrNull(row, 'description'),
    lastLifecycleState: textOrNull(row, 'lifecycle_state'),
  };
}

// Jobs whose current version uses the dataset come first, then those that write it.
const JOB_OF_DATASET = sql`
  SELECT v.job_uuid
  FROM dataset_symlinks l
  INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
  INNER JOIN datasets d ON d.uuid = l.dataset_uuid
  INNER JOIN job_versions_io_mapping io ON io.dataset_uuid = d.uuid
  INNER JOIN job_versions v ON v.uuid = io.job_version_uuid
  WHERE n.name = :namespace AND l.name = :name AND d.is_hidden IS FALSE
  ORDER BY io.is_current_job_version DESC NULLS LAST, io.io_type DESC, v.created_at DESC, v.uuid
  LIMIT 1`;

async function findStartJob(db: Queryable, { type, namespace, name }: Extract<NodeId, { type: 'dataset' | 'job' }>): Promise<Uuid | undefined> {
  const row = type === 'job' ? await findJobRow(db, namespace, name) : await JOB_OF_DATASET.first(db, { namespace, name });
  return row && text(row, type === 'job' ? 'uuid' : 'job_uuid');
}

const ALONE = { inEdges: [], outEdges: [] };

const edges = (ids: Iterable<string>, toEdge: (id: string) => Edge): Edge[] => [...new Set(ids)].sort(compareText).map(toEdge);

/**
 * The jobs and datasets around a job or dataset. A job is connected with the datasets that its current version
 * uses. `depth` is the number of jobs to go away from the start.
 */
export async function lineageOf(db: Queryable, id: NodeId, depth: number): Promise<Lineage> {
  if (id.type !== 'job' && id.type !== 'dataset') throw new InvalidArgumentError(`Node '${formatNodeId(id)}' must be of type dataset or job!`);
  const [startJob, startRow] = await Promise.all([
    findStartJob(db, id),
    id.type === 'dataset' ? DATASET_BY_NAME.first(db, { namespace: id.namespace, name: id.name }) : undefined,
  ]);
  const alone = (): Lineage => {
    if (!startRow) return { graph: [] };
    const data = toDatasetData(startRow);
    return { graph: [{ id: datasetNodeId(data.id), type: 'DATASET', data, ...ALONE }] };
  };
  if (startJob === undefined) return alone();

  const connected = await findConnectedJobs(db, startJob, depth);
  const shownAs = groupBy(connected, (job) => job.targetUuid ?? job.jobUuid);
  const datasetUuids = new Set(connected.flatMap((job) => [...job.inputs, ...job.outputs]));
  const [jobRows, datasetRows] = await Promise.all([
    JOBS.all(db, { uuids: arrayLiteral([...shownAs.keys()]) }),
    datasetUuids.size > 0 ? DATASETS.all(db, { uuids: arrayLiteral([...datasetUuids]) }) : [],
  ]);
  if (startRow && !datasetUuids.has(text(startRow, 'uuid'))) return alone();
  const runs = await findRuns(db, jobRows.flatMap((row) => row['current_run_uuid'] ?? []));

  const datasets = new Map(datasetRows.map((row) => [text(row, 'uuid'), datasetIdOf(row)]));
  const writers = new Map<Uuid, string[]>();
  const readers = new Map<Uuid, string[]>();
  const nodes: LineageNode[] = [];
  for (const row of jobRows) {
    const jobId = { namespace: text(row, 'namespace_name'), name: text(row, 'name') };
    const nodeId = jobNodeId(jobId);
    const io = shownAs.get(text(row, 'uuid'))!;
    const used = (pick: (job: JobIo) => Set<Uuid>, users: Map<Uuid, string[]>): DatasetId[] => {
      const uuids = [...new Set(io.flatMap((job) => [...pick(job)]))].filter((uuid) => datasets.has(uuid));
      for (const uuid of uuids) users.set(uuid, [...(users.get(uuid) ?? []), nodeId]);
      return uuids.map((uuid) => datasets.get(uuid)!).sort(compareDatasetIds);
    };
    const inputs = used((job) => job.inputs, readers);
    const outputs = used((job) => job.outputs, writers);
    const data: JobNodeData = {
      id: jobId,
      type: text(row, 'type') as JobType,
      name: jobId.name,
      simpleName: text(row, 'simple_name'),
      parentJobName: textOrNull(row, 'parent_job_name'),
      parentJobUuid: textOrNull(row, 'parent_job_uuid'),
      currentRunUuid: textOrNull(row, 'current_run_uuid'),
      createdAt: instant(row, 'created_at'),
      updatedAt: instant(row, 'updated_at'),
      namespace: jobId.namespace,
      inputs,
      outputs,
      location: toLocation(row, 'current_location'),
      description: textOrNull(row, 'description'),
      latestRun: runs.get(row['current_run_uuid'] ?? '')?.run ?? null,
    };
    nodes.push({
      id: nodeId,
      type: 'JOB',
      data,
      inEdges: edges(inputs.map((input) => datasetNodeId(input)), (origin) => ({ origin, destination: nodeId })),
      outEdges: edges(outputs.map((output) => datasetNodeId(output)), (destination) => ({ origin: nodeId, destination })),
    });
  }
  for (const row of datasetRows) {
    const uuid = text(row, 'uuid');
    const nodeId = datasetNodeId(datasetIdOf(row));
    nodes.push({
      id: nodeId,
      type: 'DATASET',
      data: toDatasetData(row),
      inEdges: edges(writers.get(uuid) ?? [], (origin) => ({ origin, destination: nodeId })),
      outEdges: edges(readers.get(uuid) ?? [], (destination) => ({ origin: nodeId, destination })),
    });
  }
  return { graph: nodes.sort((a, b) => compareText(a.id, b.id)) };
}

const RUN_INPUTS = sql`
  SELECT r.uuid AS id, r.started_at, r.ended_at, r.current_run_state, r.job_version_uuid, r.namespace_name, r.job_name,
    v.uuid AS dataset_version, v.version, v.namespace_name AS dataset_namespace, v.dataset_name, v.run_uuid AS produced_by
  FROM runs r
  LEFT JOIN runs_input_mapping m ON m.run_uuid = r.uuid
  LEFT JOIN dataset_versions v ON v.uuid = m.dataset_version_uuid
  WHERE r.uuid = ANY (:uuids::uuid[])
  ORDER BY r.job_name, r.uuid, v.namespace_name, v.dataset_name, v.uuid`;

/** The runs that made what a run has read, the runs that made what those have read, and so on. */
export async function upstreamRunsOf(db: Queryable, runUuid: Uuid, depth: number): Promise<UpstreamRunLineage> {
  const runs: UpstreamRun[] = [];
  const seen = new Set([runUuid]);
  let level = [runUuid];
  for (let distance = 0; distance <= Math.max(depth, 0) && level.length > 0; distance++) {
    const rows = await RUN_INPUTS.all(db, { uuids: arrayLiteral(level) });
    level = [];
    for (const [id, inputs] of groupBy(rows, (row) => text(row, 'id'))) {
      const [row] = inputs as [Row];
      runs.push({
        job: { namespace: text(row, 'namespace_name'), name: text(row, 'job_name'), version: textOrNull(row, 'job_version_uuid') },
        run: {
          id,
          start: instantOrNull(row, 'started_at'),
          end: instantOrNull(row, 'ended_at'),
          status: (textOrNull(row, 'current_run_state') ?? 'NEW') as RunState,
        },
        inputs: inputs.flatMap((input) => {
          const version = textOrNull(input, 'version');
          if (version === null) return [];
          const producedByRunId = textOrNull(input, 'produced_by');
          if (producedByRunId !== null && !seen.has(producedByRunId)) {
            seen.add(producedByRunId);
            level.push(producedByRunId);
          }
          return [{ namespace: text(input, 'dataset_namespace'), name: text(input, 'dataset_name'), version, producedByRunId }];
        }),
      });
    }
  }
  return { runs };
}
