import type { Queryable, Row } from '../db/driver.ts';
import { choice, choices, day, flag, instant, integer, optionalText, required, requiredText, time, uuid } from '../http/query.ts';
import { pathOf } from '../http/router.ts';
import type { Route } from '../http/router.ts';
import type { Namespace, RunState, Source } from '../model.ts';
import { formatNodeId, parseNodeId } from '../node-id.ts';
import type { NodeId } from '../node-id.ts';
import { readEvent } from '../openlineage/event.ts';
import { columnLineageOf } from '../store/column-lineage.ts';
import {
  countDatasets, countDatasetVersions, datasetExists, datasetFieldExists, findDataset, findDatasetRow, findDatasetVersion,
  findDatasetWithColumnLineage, listDatasets, listDatasetVersions,
} from '../store/dataset-reader.ts';
import { countEvents, listEvents } from '../store/events.ts';
import {
  countJobs, findJob, findJobRow, findJobVersion, findJobWithRuns, jobExists, listJobs, listJobVersions,
} from '../store/job-reader.ts';
import { lineageOf, upstreamRunsOf } from '../store/lineage.ts';
import { createRun, hideDataset, hideJob, hideNamespace, markRunAs, putDataset, putJob } from '../store/meta.ts';
import { findNamespace, listNamespaces, namespaceExists, upsertNamespace } from '../store/namespaces.ts';
import { instant as instantOf, isTrue, text, textOrNull } from '../store/rows.ts';
import { countRuns, findFacetsOfRun, findRun, listRuns, runExists } from '../store/run-reader.ts';
import { searchByName } from '../store/search.ts';
import { findSource, listSources, sourceExists, upsertSource } from '../store/sources.ts';
import { countEventsByType, countOverTime } from '../store/stats.ts';
import type { CountedTable } from '../store/stats.ts';
import { listTags, tagDataset, tagField, tagJob, untagDataset, untagField, untagJob, upsertTag } from '../store/tags.ts';
import { HttpError, InvalidArgumentError, NotFoundError } from '../util/errors.ts';
import type { DatasetId } from '../util/names.ts';
import { now } from '../util/time.ts';
import { readDatasetMeta, readJobMeta, readNamespaceMeta, readRunMeta, readSourceMeta } from './bodies.ts';
import { ensure, found, json, readBody, readJson, route } from './context.ts';
import type { Context } from './context.ts';
import { receive, receiveBatch } from './receive.ts';

const PAGE = { limit: integer(100, 0), offset: integer(0, 0) };
const RUN_STATES: readonly RunState[] = ['NEW', 'RUNNING', 'COMPLETED', 'ABORTED', 'FAILED', 'OTHER'];

const noNamespace = (name: string): string => `Namespace '${name}' not found.`;
const noDataset = (name: string): string => `Dataset '${name}' not found.`;
const noJob = (name: string): string => `Job '${name}' not found.`;
const noRun = (id: string): string => `Run '${id}' not found.`;
const noSource = (name: string): string => `Source '${name}' not found.`;
const noField = (field: string, dataset: string): string => `Field '${field}' not found for dataset '${dataset}'.`;

const toNamespace = (row: Row): Namespace => ({
  name: text(row, 'name'),
  createdAt: instantOf(row, 'created_at'),
  updatedAt: instantOf(row, 'updated_at'),
  ownerName: text(row, 'current_owner_name'),
  description: textOrNull(row, 'description'),
  isHidden: isTrue(row, 'is_hidden'),
});

const toSource = (row: Row): Source => ({
  type: text(row, 'type'),
  name: text(row, 'name'),
  createdAt: instantOf(row, 'created_at'),
  updatedAt: instantOf(row, 'updated_at'),
  connectionUrl: textOrNull(row, 'connection_url'),
  description: textOrNull(row, 'description'),
});

const ensureNamespaceExists = (db: Queryable, name: string): Promise<void> => ensure(namespaceExists(db, name), noNamespace(name));

async function ensureDatasetExists(db: Queryable, { namespace, name }: DatasetId): Promise<void> {
  await ensureNamespaceExists(db, namespace);
  await ensure(datasetExists(db, namespace, name), noDataset(name));
}

async function ensureJobExists(db: Queryable, { namespace, name }: DatasetId): Promise<void> {
  await ensureNamespaceExists(db, namespace);
  await ensure(jobExists(db, namespace, name), noJob(name));
}

const NAMESPACE = '/api/v1/namespaces/{namespace}';

const namespaces: Route<Context>[] = [
  route('GET', '/api/v1/namespaces', PAGE, async ({ db, query, settings }) => ({
    namespaces: (await listNamespaces(db, { ...query, excluded: settings.hiddenNamespaces })).map(toNamespace),
  })),
  route('GET', NAMESPACE, {}, async ({ db, params }) =>
    toNamespace(found(await findNamespace(db, params.namespace), noNamespace(params.namespace))),
  ),
  route('PUT', NAMESPACE, {}, async ({ db, params, request, metrics }) => {
    const { ownerName, description } = await readBody(request, readNamespaceMeta);
    const row = await db.transaction((tx) => upsertNamespace(tx, params.namespace, ownerName, description));
    metrics.namespaces.add();
    return toNamespace(row);
  }),
  route('DELETE', NAMESPACE, {}, async ({ db, params }) => {
    const row = found(await findNamespace(db, params.namespace), noNamespace(params.namespace));
    await hideNamespace(db, params.namespace);
    return toNamespace(row);
  }),
];

const SOURCE = '/api/v1/sources/{source}';

const sources: Route<Context>[] = [
  route('GET', '/api/v1/sources', PAGE, async ({ db, query }) => ({
    sources: (await listSources(db, query.limit, query.offset)).map(toSource),
  })),
  route('GET', SOURCE, {}, async ({ db, params }) => toSource(found(await findSource(db, params.source), noSource(params.source)))),
  route('PUT', SOURCE, {}, async ({ db, params, request, metrics }) => {
    const meta = await readBody(request, readSourceMeta);
    const row = await upsertSource(db, { ...meta, name: params.source });
    metrics.sources.add();
    return toSource(row);
  }),
];

const tags: Route<Context>[] = [
  route('GET', '/api/v1/tags', PAGE, async ({ db, query }) => ({ tags: await listTags(db, query.limit, query.offset) })),
  route('PUT', '/api/v1/tags/{name}', {}, async ({ db, params, request }) => {
    const description = await readBody(request, (body) => body.optionalText('description'));
    return upsertTag(db, { name: params.name, description });
  }),
];

const DATASET = '/api/v1/namespaces/{namespace}/datasets/{dataset}';

const datasets: Route<Context>[] = [
  route('GET', '/api/v1/namespaces/{namespace}/datasets', PAGE, async ({ db, params: { namespace }, query }) => {
    await ensureNamespaceExists(db, namespace);
    const [totalCount, page] = await Promise.all([
      countDatasets(db, namespace),
      listDatasets(db, namespace, query.limit, query.offset),
    ]);
    return { totalCount, datasets: page };
  }),
  route('GET', DATASET, {}, async ({ db, params: { namespace, dataset } }) => {
    await ensureNamespaceExists(db, namespace);
    return found(await findDatasetWithColumnLineage(db, namespace, dataset), noDataset(dataset));
  }),
  route('PUT', DATASET, {}, async ({ db, params: { namespace, dataset }, request, metrics }) => {
    const meta = await readBody(request, readDatasetMeta);
    await ensureNamespaceExists(db, namespace);
    if (meta.runId !== null) await ensure(runExists(db, meta.runId), noRun(meta.runId));
    await ensure(sourceExists(db, meta.sourceName), noSource(meta.sourceName));
    const saved = await putDataset(db, { namespace, name: dataset }, meta);
    metrics.datasets.add({ namespace_name: namespace, dataset_type: meta.type });
    metrics.datasetVersions.add({ namespace_name: namespace, dataset_type: meta.type, dataset_name: dataset });
    return saved;
  }),
  route('DELETE', DATASET, {}, async ({ db, params: { namespace, dataset } }) => {
    await ensureNamespaceExists(db, namespace);
    const saved = found(await findDataset(db, namespace, dataset), noDataset(dataset));
    await ensure(hideDataset(db, { namespace, name: dataset }), noDataset(dataset));
    return saved;
  }),
  route(
    'GET', `${DATASET}/versions`, PAGE,
    async ({ db, params: { namespace, dataset }, query }) => {
      await ensureDatasetExists(db, { namespace, name: dataset });
      const [versions, totalCount] = await Promise.all([
        listDatasetVersions(db, namespace, dataset, query.limit, query.offset),
        countDatasetVersions(db, namespace, dataset),
      ]);
      return { versions, totalCount };
    },
  ),
  route('GET', `${DATASET}/versions/{version}`, {}, async ({ db, params: { namespace, dataset, version } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    return found(await findDatasetVersion(db, version), `Dataset version '${version}' not found.`);
  }),
  route('POST', `${DATASET}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await tagDataset(db, await uuidOfDataset(db, namespace, dataset), [tag], now());
    return findDataset(db, namespace, dataset);
  }),
  route('DELETE', `${DATASET}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await untagDataset(db, await uuidOfDataset(db, namespace, dataset), tag);
    return findDataset(db, namespace, dataset);
  }),
  route('POST', `${DATASET}/fields/{field}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, field, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await ensure(datasetFieldExists(db, namespace, dataset, field), noField(field, dataset));
    const uuid = await uuidOfDataset(db, namespace, dataset);
    await db.transaction((tx) => tagField(tx, uuid, field, tag.toUpperCase(), now()));
    return findDataset(db, namespace, dataset);
  }),
  route('DELETE', `${DATASET}/fields/{field}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, field, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await ensure(datasetFieldExists(db, namespace, dataset, field), noField(field, dataset));
    const uuid = await uuidOfDataset(db, namespace, dataset);
    await db.transaction((tx) => untagField(tx, uuid, field, tag.toUpperCase()));
    return findDataset(db, namespace, dataset);
  }),
];

async function uuidOfDataset(db: Queryable, namespace: string, name: string): Promise<string> {
  return text(found(await findDatasetRow(db, namespace, name), noDataset(name)), 'uuid');
}

async function uuidOfJob(db: Queryable, namespace: string, name: string): Promise<string> {
  return text(found(await findJobRow(db, namespace, name), noJob(name)), 'uuid');
}

const JOB = '/api/v1/namespaces/{namespace}/jobs/{job}';
const JOBS_PAGE = { lastRunStates: choices(RUN_STATES), ...PAGE };

async function jobsPage(db: Queryable, namespace: string | undefined, query: { lastRunStates: RunState[]; limit: number; offset: number }) {
  const filter = { namespace, lastRunStates: query.lastRunStates };
  const [totalCount, jobs] = await Promise.all([countJobs(db, filter), listJobs(db, filter, query.limit, query.offset)]);
  return { totalCount, jobs };
}

/** Sends requests for a job that was renamed to the job that replaced it. */
const forJob = (
  method: Route<Context>['method'],
  path: string,
  handle: Route<Context>['handle'],
): Route<Context> => ({
  method,
  path,
  handle: async (context, params) => {
    const { namespace, job } = params as { namespace: string; job: string };
    const row = await findJobRow(context.db, namespace, job);
    if (!row || text(row, 'name') === job) return handle(context, params);
    const target = pathOf(path, { ...params, namespace: text(row, 'namespace_name'), job: text(row, 'name') });
    return new Response(null, { status: 301, headers: { Location: context.url.origin + target + context.url.search } });
  },
});

const jobs: Route<Context>[] = [
  route('GET', '/api/v1/jobs', JOBS_PAGE, ({ db, query }) => jobsPage(db, undefined, query)),
  route('GET', '/api/v1/namespaces/{namespace}/jobs', JOBS_PAGE, ({ db, params, query }) => jobsPage(db, params.namespace, query)),
  ...[
    route('GET', JOB, {}, async ({ db, params: { namespace, job } }) => {
      await ensureNamespaceExists(db, namespace);
      return found(await findJobWithRuns(db, namespace, job), noJob(job));
    }),
    route('PUT', JOB, {}, async ({ db, params: { namespace, job }, request, metrics }) => {
      const meta = await readBody(request, readJobMeta);
      await ensureNamespaceExists(db, namespace);
      if (meta.runId !== null) {
        const run = await findRun(db, meta.runId);
        if (run?.namespace !== namespace || run.jobName !== job) throw new NotFoundError(noRun(meta.runId));
      }
      for (const { namespace, name } of [...meta.inputs, ...meta.outputs]) {
        await ensure(datasetExists(db, namespace, name), noDataset(name));
      }
      const saved = await putJob(db, { namespace, name: job }, meta);
      metrics.jobs.add({ namespace_name: namespace, job_type: meta.type });
      return saved;
    }),
    route('DELETE', JOB, {}, async ({ db, params: { namespace, job } }) => {
      await ensureNamespaceExists(db, namespace);
      const { uuid, job: saved } = found(await findJob(db, namespace, job), noJob(job));
      await hideJob(db, uuid);
      return saved;
    }),
    route('GET', `${JOB}/versions`, PAGE, async ({ db, params: { namespace, job }, query }) => {
      await ensureJobExists(db, { namespace, name: job });
      return { versions: await listJobVersions(db, namespace, job, query.limit, query.offset) };
    }),
    route('GET', `${JOB}/versions/{version}`, {}, async ({ db, params: { namespace, job, version } }) => {
      await ensureJobExists(db, { namespace, name: job });
      return found(await findJobVersion(db, namespace, job, version), `Job version '${version}' not found.`);
    }),
    route('GET', `${JOB}/runs`, PAGE, async ({ db, params: { namespace, job }, query }) => {
      await ensureJobExists(db, { namespace, name: job });
      const [runs, totalCount] = await Promise.all([
        listRuns(db, namespace, job, query.limit, query.offset),
        countRuns(db, namespace, job),
      ]);
      return { runs, totalCount };
    }),
    route('POST', `${JOB}/runs`, {}, async ({ db, params: { namespace, job }, request, url }) => {
      const meta = await readBody(request, readRunMeta);
      await ensureJobExists(db, { namespace, name: job });
      if (meta.id !== null && (await runExists(db, meta.id))) {
        throw new HttpError(400, `Run '${meta.id}' already exists for '${job}' under namespace '${namespace}'.`);
      }
      const run = await createRun(db, { namespace, name: job }, meta);
      return json(run, 201, { Location: `${url.origin}/api/v1/jobs/runs/${run.id}` });
    }),
    route('POST', `${JOB}/tags/{tag}`, {}, async ({ db, params: { namespace, job, tag } }) => {
      await ensureJobExists(db, { namespace, name: job });
      const uuid = await uuidOfJob(db, namespace, job);
      await db.transaction((tx) => tagJob(tx, uuid, [tag], now()));
      return found(await findJob(db, namespace, job), noJob(job)).job;
    }),
    route('DELETE', `${JOB}/tags/{tag}`, {}, async ({ db, params: { namespace, job, tag } }) => {
      await ensureJobExists(db, { namespace, name: job });
      await untagJob(db, await uuidOfJob(db, namespace, job), tag);
      return found(await findJob(db, namespace, job), noJob(job)).job;
    }),
  ].map(({ method, path, handle }) => forJob(method, path, handle)),
];

const RUN = '/api/v1/jobs/runs/{id}';

const transition = (action: string, state: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'ABORTED'): Route<Context> =>
  route('POST', `${RUN}/${action}`, { at: instant }, async ({ db, params: { id }, query: { at }, metrics }) => {
    await ensure(runExists(db, id), noRun(id));
    const run = await markRunAs(db, id, state, at);
    metrics.runsActive.add({}, state === 'RUNNING' ? 1 : -1);
    if (state === 'COMPLETED') metrics.runsCompleted.add();
    return run;
  });

const runs: Route<Context>[] = [
  route('GET', RUN, {}, async ({ db, params: { id } }) => found(await findRun(db, id), noRun(id)).run),
  route(
    'GET', `${RUN}/facets`, { type: required(choice(['RUN', 'JOB', 'DATASET'])) },
    async ({ db, params: { id }, query: { type } }) => {
      await ensure(runExists(db, id), noRun(id));
      const facets = type === 'DATASET' ? null : await findFacetsOfRun(db, id, type === 'RUN' ? 'run' : 'job');
      return facets ?? new Response(null, { status: 200 });
    },
  ),
  transition('start', 'RUNNING'),
  transition('complete', 'COMPLETED'),
  transition('fail', 'FAILED'),
  transition('abort', 'ABORTED'),
];

function readNodeId(nodeId: string): readonly [NodeId, ...NodeId[]] {
  try {
    return parseNodeId(nodeId);
  } catch (error) {
    throw error instanceof InvalidArgumentError ? new NotFoundError(error.message) : error;
  }
}

/** Throws the error of the usual reading of a node id when no reading of it is a node that exists. */
async function findNode(db: Queryable, readings: readonly [NodeId, ...NodeId[]]): Promise<NodeId> {
  const checks = async (id: NodeId): Promise<string | undefined> => {
    if (id.type === 'run') return (await runExists(db, id.runId)) ? undefined : noRun(id.runId);
    const { namespace, name } = id;
    if (id.type === 'job') return (await jobExists(db, namespace, name)) ? undefined : noJob(name);
    if (!(await datasetExists(db, namespace, name))) return noDataset(name);
    if (id.type === 'dataset') return undefined;
    return (await datasetFieldExists(db, namespace, name, id.field)) ? undefined : noField(id.field, name);
  };
  let problem: string | undefined;
  for (const id of readings) {
    const missing = await checks(id);
    if (missing === undefined) return id;
    problem ??= missing;
  }
  throw new NotFoundError(problem!);
}

const lineage: Route<Context>[] = [
  route('POST', '/api/v1/lineage', {}, async (context) => {
    await receive(context, readEvent(await readJson(context.request), context.settings.strictRunEvents));
    return new Response(null, { status: 201 });
  }),
  route('POST', '/api/v1/lineage/batch', {}, async (context) => receiveBatch(context, await readJson(context.request))),
  route('GET', '/api/v1/lineage', { nodeId: required(optionalText), depth: integer(20) }, async ({ db, query }) => {
    const id = await findNode(db, readNodeId(query.nodeId));
    if (id.type !== 'dataset' && id.type !== 'job') {
      throw new NotFoundError(`Node '${formatNodeId(id)}' must be of type dataset or job!`);
    }
    return lineageOf(db, id, query.depth);
  }),
  route(
    'GET', '/api/v1/column-lineage',
    { nodeId: required(optionalText), depth: integer(20), withDownstream: flag },
    async ({ db, query: { nodeId, depth, withDownstream } }) => {
      const readings = readNodeId(nodeId);
      const [first] = readings;
      if (first.type === 'run') throw new HttpError(400, `Node '${nodeId}' must be of type dataset, dataset field or job`);
      if (withDownstream && first.version !== undefined) {
        throw new HttpError(400, 'Node version cannot be specified when withDownstream is true');
      }
      for (const id of readings) {
        const graph = await columnLineageOf(db, id, { depth, withDownstream });
        if (graph) return graph;
      }
      throw new NotFoundError('Could not find node');
    },
  ),
  route('GET', '/api/v1/runlineage/upstream', { runId: required(uuid), depth: integer(20) }, async ({ db, query: { runId, depth } }) => {
    await ensure(runExists(db, runId), noRun(runId));
    return upstreamRunsOf(db, runId, depth);
  }),
  route(
    'GET', '/api/v1/events/lineage',
    {
      before: time('2030-01-01T00:00:00Z'),
      after: time('1970-01-01T00:00:00Z'),
      sortDirection: choice(['DESC', 'ASC'], 'DESC'),
      ...PAGE,
    },
    async ({ db, query: { before, after, sortDirection, limit, offset } }) => {
      const [totalCount, events] = await Promise.all([
        countEvents(db, { before, after }),
        listEvents(db, { before, after, sort: sortDirection === 'ASC' ? 'asc' : 'desc', limit, offset }),
      ]);
      return { totalCount, events };
    },
  ),
];

const search = route(
  'GET', '/api/v1/search',
  {
    q: requiredText,
    filter: choice(['DATASET', 'JOB']),
    sort: choice(['NAME', 'UPDATE_AT'], 'NAME'),
    limit: integer(10, 0),
    namespace: optionalText,
    before: day,
    after: day,
  },
  async ({ db, query: { q, ...options } }) => {
    const results = await searchByName(db, { query: q, ...options });
    return { results, totalCount: results.length };
  },
);

const STATS = { period: choice(['DAY', 'WEEK']), timezone: optionalText };

function periodOf(period: 'DAY' | 'WEEK' | undefined): 'DAY' | 'WEEK' {
  if (period === undefined) throw new HttpError(400, 'Invalid period');
  return period;
}

const growthOf = (table: CountedTable): Route<Context> =>
  route('GET', `/api/v1/stats/${table}`, STATS, ({ db, query: { period, timezone = 'UTC' } }) =>
    countOverTime(db, table, periodOf(period), timezone),
  );

const stats: Route<Context>[] = [
  route('GET', '/api/v1/stats/lineage-events', STATS, async ({ db, query: { period, timezone } }) => {
    if (period === 'WEEK' && timezone === undefined) throw new HttpError(400, "Timezone must be specified for period 'WEEK'");
    return countEventsByType(db, periodOf(period), timezone ?? 'UTC');
  }),
  growthOf('jobs'),
  growthOf('datasets'),
  growthOf('sources'),
];

/** The routes of the REST API, version 1. */
export const REST_ROUTES: readonly Route<Context>[] = [
  ...namespaces, ...sources, ...tags, ...datasets, ...jobs, ...runs, ...lineage, search, ...stats,
];
