import type { Row } from '../db/driver.ts';
import { sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import { jsonObject, text, textOrNull } from '../store/rows.ts';
import { compareDatasetIds } from '../util/names.ts';
import type { DatasetId } from '../util/names.ts';
import type { Loaders } from './loader.ts';

type Resolver = (source: Row, args: Readonly<Record<string, unknown>>, loaders: Loaders) => unknown;

// Statements for `Loaders`: they read the rows of many keys at once.

/** The rows of a table or view by their id. */
const byId = (table: string): Statement => sql`SELECT t.uuid AS key, t.* FROM ${table} t WHERE t.uuid = ANY (:keys::uuid[])`;
/** The rows of a table or view that refer to something with a column of their own. */
const byReference = (table: string, column: string, order: string): Statement =>
  sql`SELECT t.${column} AS key, t.* FROM ${table} t WHERE t.${column} = ANY (:keys::uuid[]) ORDER BY ${order}`;
/** The rows of a table or view that a mapping table connects with something. */
const byMapping = (table: string, mapping: string, own: string, other: string, order: string): Statement => sql`
  SELECT m.${other} AS key, t.* FROM ${table} t INNER JOIN ${mapping} m ON m.${own} = t.uuid
  WHERE m.${other} = ANY (:keys::uuid[]) ORDER BY ${order}`;

const NEWEST = 't.created_at DESC, t.uuid';
const BY_NAME = 't.namespace_name, t.name';
/** Versions of jobs that are not hidden. */
const JOB_VERSIONS = '(SELECT v.* FROM job_versions v WHERE v.job_uuid IN (SELECT j.uuid FROM jobs_view j))';

// The view has one row for each name of a dataset. This takes the one with the primary name.
const DATASET = sql`
  SELECT t.uuid AS key, t.*
  FROM datasets_view t
  INNER JOIN dataset_symlinks l ON l.dataset_uuid = t.uuid AND l.is_primary AND l.name = t.name AND l.namespace_uuid = t.namespace_uuid
  WHERE t.uuid = ANY (:keys::uuid[])`;
const DATASET_FIELDS = byReference('dataset_fields', 'dataset_uuid', 't.name, t.created_at, t.uuid');
const DATASET_TAGS = byMapping('tags', 'datasets_tag_mapping', 'tag_uuid', 'dataset_uuid', 't.name');
const DATASET_VERSION = byId('dataset_versions');
const DATASET_VERSION_FIELDS = byMapping(
  'dataset_fields', 'dataset_versions_field_mapping', 'dataset_field_uuid', 'dataset_version_uuid', 't.name, t.created_at, t.uuid',
);
const DATASET_VERSIONS = byReference('dataset_versions', 'dataset_uuid', NEWEST);
const FIELD_TAGS = byMapping('tags', 'dataset_fields_tag_mapping', 'tag_uuid', 'dataset_field_uuid', 't.name');
const FIELD_VERSIONS = byMapping(
  'dataset_versions', 'dataset_versions_field_mapping', 'dataset_version_uuid', 'dataset_field_uuid', NEWEST,
);
const JOB = byId('jobs_view');
const JOB_VERSION = byId(JOB_VERSIONS);
const VERSIONS_OF_JOB = byReference(JOB_VERSIONS, 'job_uuid', NEWEST);
const jobVersionIo = (ioType: string): Statement => sql`
  SELECT m.job_version_uuid AS key, t.* FROM datasets_view t INNER JOIN job_versions_io_mapping m ON m.dataset_uuid = t.uuid
  WHERE m.job_version_uuid = ANY (:keys::uuid[]) AND m.io_type = '${ioType}' ORDER BY ${BY_NAME}`;
const JOB_VERSION_INPUTS = jobVersionIo('INPUT');
const JOB_VERSION_OUTPUTS = jobVersionIo('OUTPUT');
const jobVersionsWith = (ioType: string): Statement => sql`
  SELECT m.dataset_uuid AS key, t.* FROM ${JOB_VERSIONS} t INNER JOIN job_versions_io_mapping m ON m.job_version_uuid = t.uuid
  WHERE m.dataset_uuid = ANY (:keys::uuid[]) AND m.io_type = '${ioType}' ORDER BY ${NEWEST}`;
const VERSIONS_WITH_INPUT = jobVersionsWith('INPUT');
const VERSIONS_WITH_OUTPUT = jobVersionsWith('OUTPUT');
const NAMESPACE = byId('namespaces');
const NAMESPACE_DATASETS = byReference('datasets_view', 'namespace_uuid', BY_NAME);
const NAMESPACE_JOBS = byReference('jobs_view', 'namespace_uuid', BY_NAME);
const NAMESPACE_OWNERS = byMapping('owners', 'namespace_ownerships', 'owner_uuid', 'namespace_uuid', 'm.started_at, t.name');
const OWNER = sql`SELECT t.name AS key, t.* FROM owners t WHERE t.name = ANY (:keys::text[])`;
const OWNER_NAMESPACES = byMapping('namespaces', 'namespace_ownerships', 'namespace_uuid', 'owner_uuid', 't.name');
const RUN = byId('runs_view');
const RUN_ARGS = byId('run_args');
const RUN_INPUTS = byMapping(
  'dataset_versions', 'runs_input_mapping', 'dataset_version_uuid', 'run_uuid', 't.namespace_name, t.dataset_name, t.created_at',
);
const RUN_OUTPUTS = byReference('dataset_versions', 'run_uuid', 't.namespace_name, t.dataset_name, t.created_at');
const RUN_STATE = byId('run_states');
const RUN_STATES = byReference('run_states', 'run_uuid', 't.transitioned_at DESC');
const SOURCE = byId('sources');
const SOURCE_DATASETS = byReference('datasets_view', 'source_uuid', BY_NAME);
const TAG_DATASETS = byMapping('datasets_view', 'datasets_tag_mapping', 'dataset_uuid', 'tag_uuid', BY_NAME);
const TAG_FIELDS = byMapping('dataset_fields', 'dataset_fields_tag_mapping', 'dataset_field_uuid', 'tag_uuid', 't.name, t.uuid');

const one = (statement: Statement, column: string): Resolver => (row, _args, loaders) => loaders.one(statement, row[column]);
const many = (statement: Statement, column = 'uuid'): Resolver => (row, _args, loaders) => loaders.many(statement, row[column]);

// Statements that run once.
const DATASETS = sql`SELECT * FROM datasets_view t ORDER BY ${BY_NAME}`;
const JOBS = sql`SELECT * FROM jobs_view t ORDER BY ${BY_NAME}`;
const NAMESPACE_BY_NAME = sql`SELECT * FROM namespaces WHERE name = :name`;
const DATASET_BY_NAME = sql`SELECT * FROM datasets_view t WHERE t.namespace_name = :namespace AND t.name = :name`;
const JOB_BY_NAME = sql`SELECT * FROM jobs_view t WHERE t.namespace_name = :namespace AND t.name = :name`;

const byName = (statement: Statement): Resolver => async (_row, args, loaders) =>
  (await loaders.all(statement, { namespace: String(args['namespace']), name: String(args['name']) }))[0] ?? null;

type LineageType = 'JOB' | 'DATASET';

export interface LineageEntry extends DatasetId {
  readonly type: LineageType;
  readonly data: Row;
  readonly inEdges: readonly (DatasetId & { readonly type: LineageType })[];
  readonly outEdges: readonly (DatasetId & { readonly type: LineageType })[];
}

// The datasets of the current versions of jobs, and the jobs whose current version uses a dataset.
const IO_OF_JOB = (ioType: string): Statement => sql`
  SELECT j.uuid AS key, t.*
  FROM jobs_view j
  INNER JOIN job_versions_io_mapping m ON m.job_version_uuid = j.current_version_uuid AND m.io_type = '${ioType}'
  INNER JOIN datasets_view t ON t.uuid = m.dataset_uuid
  WHERE j.uuid = ANY (:keys::uuid[])
  ORDER BY ${BY_NAME}`;
const JOBS_OF_DATASET = (ioType: string): Statement => sql`
  SELECT m.dataset_uuid AS key, t.*
  FROM job_versions_io_mapping m INNER JOIN jobs_view t ON t.current_version_uuid = m.job_version_uuid
  WHERE m.dataset_uuid = ANY (:keys::uuid[]) AND m.io_type = '${ioType}'
  ORDER BY ${BY_NAME}`;
const CURRENT_INPUTS = IO_OF_JOB('INPUT');
const CURRENT_OUTPUTS = IO_OF_JOB('OUTPUT');
const READERS = JOBS_OF_DATASET('INPUT');
const WRITERS = JOBS_OF_DATASET('OUTPUT');

const idOf = (row: Row): DatasetId => ({ namespace: text(row, 'namespace_name'), name: text(row, 'name') });
const edges = (rows: readonly Row[], type: LineageType): LineageEntry['inEdges'] => {
  const unique = new Map(rows.map((row) => [JSON.stringify(idOf(row)), { ...idOf(row), type }]));
  return [...unique.values()];
};

/** Follows the datasets of a job to the jobs that share them, `depth` levels far. The job itself is level 1. */
const lineageFromJob: Resolver = async (_row, { namespace, name, depth }, loaders) => {
  const reached = new Map<string, { readonly job: Row; readonly outputs: readonly Row[]; readonly inputs: readonly Row[] }>();
  const start = await loaders.all(JOB_BY_NAME, { namespace: String(namespace), name: String(name) });
  let level: readonly Row[] = Number(depth) < 1 ? [] : start;
  for (let distance = 1; level.length > 0; distance++) {
    const found = await Promise.all(
      level.map(async (job) => {
        const uuid = text(job, 'uuid');
        const [outputs, inputs] = await Promise.all([loaders.many(CURRENT_OUTPUTS, uuid), loaders.many(CURRENT_INPUTS, uuid)]);
        return { job, outputs, inputs };
      }),
    );
    for (const entry of found) reached.set(text(entry.job, 'uuid'), entry);
    if (distance >= Number(depth)) break;
    const datasets = [...new Set(found.flatMap(({ outputs, inputs }) => [...outputs, ...inputs]).map((row) => text(row, 'uuid')))];
    const next = await Promise.all(datasets.flatMap((uuid) => [loaders.many(READERS, uuid), loaders.many(WRITERS, uuid)]));
    level = [...new Map(next.flat().map((job) => [text(job, 'uuid'), job])).values()].filter((job) => !reached.has(text(job, 'uuid')));
  }
  const graph = new Map<string, LineageEntry | Promise<LineageEntry>>();
  for (const { job, outputs, inputs } of [...reached.values()].sort((a, b) => compareByName(idOf(a.job), idOf(b.job)))) {
    graph.set(text(job, 'uuid'), {
      ...idOf(job), type: 'JOB', data: job, inEdges: edges(outputs, 'DATASET'), outEdges: edges(inputs, 'DATASET'),
    });
    for (const dataset of [...outputs, ...inputs]) {
      const key = JSON.stringify(idOf(dataset));
      if (!graph.has(key)) graph.set(key, datasetEntry(dataset, loaders));
    }
  }
  return { graph: await Promise.all(graph.values()) };
};

const compareByName = (a: DatasetId, b: DatasetId): number =>
  a.name === b.name ? compareDatasetIds(a, b) : a.name < b.name ? -1 : 1;

async function datasetEntry(dataset: Row, loaders: Loaders): Promise<LineageEntry> {
  const uuid = text(dataset, 'uuid');
  const [writers, readers] = await Promise.all([loaders.many(WRITERS, uuid), loaders.many(READERS, uuid)]);
  return { ...idOf(dataset), type: 'DATASET', data: dataset, inEdges: edges(writers, 'JOB'), outEdges: edges(readers, 'JOB') };
}

/** How a field gets its value where it is not a column of the row. */
export const RESOLVERS: Readonly<Record<string, Readonly<Record<string, Resolver>>>> = {
  Query: {
    datasets: (_row, _args, loaders) => loaders.all(DATASETS),
    dataset: byName(DATASET_BY_NAME),
    namespace: async (_row, { name }, loaders) => (await loaders.all(NAMESPACE_BY_NAME, { name: String(name) }))[0] ?? null,
    jobs: (_row, _args, loaders) => loaders.all(JOBS),
    job: byName(JOB_BY_NAME),
    lineageFromJob,
  },
  Dataset: {
    source: one(SOURCE, 'source_uuid'),
    namespace: one(NAMESPACE, 'namespace_uuid'),
    currentVersion: one(DATASET_VERSION, 'current_version_uuid'),
    fields: many(DATASET_FIELDS),
    jobVersionAsInput: many(VERSIONS_WITH_INPUT),
    jobVersionAsOutput: many(VERSIONS_WITH_OUTPUT),
    tags: many(DATASET_TAGS),
    versions: many(DATASET_VERSIONS),
  },
  DatasetField: {
    dataset: one(DATASET, 'dataset_uuid'),
    versions: many(FIELD_VERSIONS),
    tags: many(FIELD_TAGS),
  },
  DatasetVersion: {
    dataset: one(DATASET, 'dataset_uuid'),
    fields: many(DATASET_VERSION_FIELDS),
    run: one(RUN, 'run_uuid'),
  },
  Job: {
    versions: many(VERSIONS_OF_JOB),
    namespace: one(NAMESPACE, 'namespace_uuid'),
    currentVersion: one(JOB_VERSION, 'current_version_uuid'),
  },
  JobVersion: {
    latestRun: one(RUN, 'latest_run_uuid'),
    job: one(JOB, 'job_uuid'),
    inputs: many(JOB_VERSION_INPUTS),
    outputs: many(JOB_VERSION_OUTPUTS),
  },
  Namespace: {
    owners: many(NAMESPACE_OWNERS),
    currentOwner: one(OWNER, 'current_owner_name'),
    jobs: many(NAMESPACE_JOBS),
    datasets: many(NAMESPACE_DATASETS),
  },
  Owner: { namespaces: many(OWNER_NAMESPACES) },
  Run: {
    jobVersion: one(JOB_VERSION, 'job_version_uuid'),
    runArgs: async (row, _args, loaders) => {
      const args = await loaders.one(RUN_ARGS, row['run_args_uuid']);
      return args && jsonObject(args, 'args');
    },
    currentState: (row) => textOrNull(row, 'current_run_state'),
    startState: one(RUN_STATE, 'start_run_state_uuid'),
    endState: one(RUN_STATE, 'end_run_state_uuid'),
    states: many(RUN_STATES),
    inputs: many(RUN_INPUTS),
    outputs: many(RUN_OUTPUTS),
  },
  RunStateRecord: { run: one(RUN, 'run_uuid') },
  Source: { datasets: many(SOURCE_DATASETS) },
  Tag: { fields: many(TAG_FIELDS), datasets: many(TAG_DATASETS) },
};
