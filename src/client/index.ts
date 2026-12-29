import type {
  ColumnLineageGraph, Dataset, DatasetId, DatasetType, DatasetVersion, IntervalMetric, Job, JobType, JobVersion, Lineage,
  LineageMetric, Namespace, Run, RunFacets, RunState, SearchResult, Source, Tag, UpstreamRunLineage,
} from '../model.ts';
import type { SearchHits } from '../search/search-index.ts';
import { MarquezError } from './error.ts';
import type { LineageBatchResult, LineageEvent, Timestamp } from './event.ts';
import { Listing } from './listing.ts';
import type { ItemPage, PageOptions } from './listing.ts';

export type * from '../model.ts';
export type { SearchHits } from '../search/search-index.ts';
export { MarquezError } from './error.ts';
export type { MarquezErrorCode } from './error.ts';
export type * from './event.ts';
export { Listing } from './listing.ts';
export type { ItemPage, PageOptions } from './listing.ts';

export interface MarquezClientOptions {
  /** Where the server is. The default is `http://localhost:5000`. */
  readonly url?: string | URL | undefined;
  /** Sent as a bearer token, for servers behind a proxy that asks for one. */
  readonly apiKey?: string | undefined;
  /** Headers of every request. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** How long to wait for an answer in milliseconds. Defaults to 30,000. Use `0` to wait forever. Maximum 2,147,483,647. */
  readonly timeout?: number | undefined;
  /** Ends every request of this client when it is aborted. */
  readonly signal?: AbortSignal | undefined;
  /** Sends the requests. The default is the global `fetch`; the `fetch` of a `Marquez` works without a network. */
  readonly fetch?: ((request: Request) => Promise<Response>) | undefined;
}

export interface NamespaceInput {
  readonly ownerName: string;
  readonly description?: string | null | undefined;
}

export interface SourceInput {
  /** For example `POSTGRESQL`. */
  readonly type: string;
  readonly connectionUrl: string;
  readonly description?: string | null | undefined;
}

export interface FieldInput {
  readonly name: string;
  readonly type?: string | null | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly description?: string | null | undefined;
}

export interface DatasetInput {
  /** The default is `DB_TABLE`. */
  readonly type?: DatasetType | undefined;
  /** The default is the name of the dataset. */
  readonly physicalName?: string | undefined;
  readonly sourceName: string;
  readonly fields?: readonly FieldInput[] | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly description?: string | null | undefined;
  /** The run that writes the dataset. */
  readonly runId?: string | undefined;
  /** The URL of the schema. A `STREAM` needs one. */
  readonly schemaLocation?: string | undefined;
}

export interface JobInput {
  /** The default is `BATCH`. */
  readonly type?: JobType | undefined;
  readonly inputs?: readonly DatasetId[] | undefined;
  readonly outputs?: readonly DatasetId[] | undefined;
  /** Where the code is. */
  readonly location?: string | null | undefined;
  readonly description?: string | null | undefined;
  /** The run that has these inputs and outputs. */
  readonly runId?: string | undefined;
}

export interface RunInput {
  /** The default is a new id. */
  readonly id?: string | undefined;
  readonly nominalStartTime?: Timestamp | undefined;
  readonly nominalEndTime?: Timestamp | undefined;
  readonly args?: Readonly<Record<string, string>> | undefined;
}

export interface JobListOptions extends PageOptions {
  /** Only jobs whose last run is in one of these states, and jobs that never ran. */
  readonly lastRunStates?: readonly RunState[] | undefined;
}

export interface EventListOptions extends PageOptions {
  readonly before?: Timestamp | undefined;
  readonly after?: Timestamp | undefined;
  /** The default is `DESC`, the newest event first. */
  readonly sortDirection?: 'ASC' | 'DESC' | undefined;
}

export interface SearchOptions {
  readonly filter?: 'DATASET' | 'JOB' | undefined;
  /** The default is `NAME`. */
  readonly sort?: 'NAME' | 'UPDATE_AT' | undefined;
  /** The default is 10. */
  readonly limit?: number | undefined;
  readonly namespace?: string | undefined;
  /** Only what was updated before this day (`YYYY-MM-DD`). */
  readonly before?: string | undefined;
  /** Only what was updated after this day has started (`YYYY-MM-DD`). */
  readonly after?: string | undefined;
}

export interface DepthOptions {
  /** How many steps to follow. The default is 20. */
  readonly depth?: number | undefined;
}

export interface ColumnLineageOptions extends DepthOptions {
  /** Also follow the fields that are made from this one. */
  readonly withDownstream?: boolean | undefined;
}

export interface StatsOptions {
  /** `DAY` counts by hour, `WEEK` by day. The default is `DAY`. */
  readonly period?: 'DAY' | 'WEEK' | undefined;
  /** Where the days of a week begin and end, for example `Europe/Paris`. The default is `UTC`. */
  readonly timezone?: string | undefined;
}

type Query = Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;

const timeText = (time: Timestamp | undefined): string | undefined => (time instanceof Date ? time.toISOString() : time);

/** Fills the names into a path: `path\`/namespaces/${name}\``. */
const path = (strings: TemplateStringsArray, ...names: readonly string[]): string => String.raw({ raw: strings }, ...names.map(encodeURIComponent));

/** Makes the id of a dataset in a lineage graph. */
export const datasetNode = (namespace: string, name: string): string => `dataset:${namespace}:${name}`;

/** Makes the id of a job in a lineage graph. */
export const jobNode = (namespace: string, name: string): string => `job:${namespace}:${name}`;

/** Pins a column lineage graph to the output versions of this run. */
export const runNode = (runId: string): string => `run:${runId}`;

/** Makes the id of a dataset field in a column lineage graph. */
export const datasetFieldNode = (namespace: string, dataset: string, field: string): string => `datasetField:${namespace}:${dataset}:${field}`;

/**
 * Talks to a Marquez server.
 *
 * ```ts
 * const marquez = new MarquezClient({ url: 'http://localhost:5000' });
 * const { graph } = await marquez.getLineage(datasetNode('food_delivery', 'public.orders'));
 * ```
 */
export class MarquezClient {
  private readonly options: MarquezClientOptions;
  private readonly base: string;
  private readonly send: (request: Request) => Promise<Response>;

  constructor(options: MarquezClientOptions = {}) {
    const { timeout } = options;
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 0x7fff_ffff)) {
      throw new RangeError('timeout must be an integer between 0 and 2147483647 milliseconds');
    }
    this.options = { ...options };
    this.base = String(options.url ?? 'http://localhost:5000').replace(/\/+$/, '');
    this.send = options.fetch ?? ((request) => fetch(request));
  }

  /** The same client with other options, for example a `signal` or a longer `timeout`. */
  with(options: MarquezClientOptions): MarquezClient {
    return new MarquezClient({ ...this.options, ...options });
  }

  /** Sends an OpenLineage event. The server has stored it when this resolves. */
  async emit(event: LineageEvent): Promise<void> {
    await this.request('POST', '/api/v1/lineage', {}, event);
  }

  /** Sends events together. Servers that acknowledge with HTTP 204 return no report. */
  emitBatch<const Events extends readonly LineageEvent[]>(events: Events): Promise<LineageBatchResult | undefined> {
    return this.request('POST', '/api/v1/lineage/batch', {}, events);
  }

  // Namespaces

  listNamespaces(options: PageOptions = {}): Listing<Namespace> {
    return this.list('/api/v1/namespaces', 'namespaces', options);
  }

  getNamespace(namespace: string): Promise<Namespace> {
    return this.get(path`/api/v1/namespaces/${namespace}`);
  }

  /** Creates a namespace, or changes its owner and its description. */
  createNamespace(namespace: string, input: NamespaceInput): Promise<Namespace> {
    return this.request('PUT', path`/api/v1/namespaces/${namespace}`, {}, input);
  }

  /** Marks a namespace as hidden, with its datasets and jobs. A new event brings it back. */
  deleteNamespace(namespace: string): Promise<Namespace> {
    return this.request('DELETE', path`/api/v1/namespaces/${namespace}`);
  }

  // Sources

  listSources(options: PageOptions = {}): Listing<Source> {
    return this.list('/api/v1/sources', 'sources', options);
  }

  getSource(source: string): Promise<Source> {
    return this.get(path`/api/v1/sources/${source}`);
  }

  /** Creates or changes a source. */
  createSource(source: string, input: SourceInput): Promise<Source> {
    return this.request('PUT', path`/api/v1/sources/${source}`, {}, input);
  }

  // Datasets

  listDatasets(namespace: string, options: PageOptions = {}): Listing<Dataset> {
    return this.list(path`/api/v1/namespaces/${namespace}/datasets`, 'datasets', options);
  }

  getDataset(namespace: string, dataset: string): Promise<Dataset> {
    return this.get(path`/api/v1/namespaces/${namespace}/datasets/${dataset}`);
  }

  /** Creates a dataset, or a new version of it when something changed. */
  createDataset(namespace: string, dataset: string, input: DatasetInput): Promise<Dataset> {
    return this.request('PUT', path`/api/v1/namespaces/${namespace}/datasets/${dataset}`, {}, {
      type: 'DB_TABLE',
      physicalName: dataset,
      ...input,
    });
  }

  /** Hides a dataset. A new event brings it back. */
  deleteDataset(namespace: string, dataset: string): Promise<Dataset> {
    return this.request('DELETE', path`/api/v1/namespaces/${namespace}/datasets/${dataset}`);
  }

  /** The versions of a dataset, the newest one first. */
  listDatasetVersions(namespace: string, dataset: string, options: PageOptions = {}): Listing<DatasetVersion> {
    return this.list(path`/api/v1/namespaces/${namespace}/datasets/${dataset}/versions`, 'versions', options);
  }

  getDatasetVersion(namespace: string, dataset: string, version: string): Promise<DatasetVersion> {
    return this.get(path`/api/v1/namespaces/${namespace}/datasets/${dataset}/versions/${version}`);
  }

  tagDataset(namespace: string, dataset: string, tag: string): Promise<Dataset> {
    return this.request('POST', path`/api/v1/namespaces/${namespace}/datasets/${dataset}/tags/${tag}`);
  }

  untagDataset(namespace: string, dataset: string, tag: string): Promise<Dataset> {
    return this.request('DELETE', path`/api/v1/namespaces/${namespace}/datasets/${dataset}/tags/${tag}`);
  }

  tagField(namespace: string, dataset: string, field: string, tag: string): Promise<Dataset> {
    return this.request('POST', path`/api/v1/namespaces/${namespace}/datasets/${dataset}/fields/${field}/tags/${tag}`);
  }

  untagField(namespace: string, dataset: string, field: string, tag: string): Promise<Dataset> {
    return this.request('DELETE', path`/api/v1/namespaces/${namespace}/datasets/${dataset}/fields/${field}/tags/${tag}`);
  }

  // Jobs

  /** The jobs of a namespace, or of all namespaces when it is `null`. */
  listJobs(namespace: string | null = null, { lastRunStates, ...page }: JobListOptions = {}): Listing<Job> {
    const jobs = namespace === null ? '/api/v1/jobs' : path`/api/v1/namespaces/${namespace}/jobs`;
    return this.list(jobs, 'jobs', page, { lastRunStates });
  }

  getJob(namespace: string, job: string): Promise<Job> {
    return this.get(path`/api/v1/namespaces/${namespace}/jobs/${job}`);
  }

  /** Creates a job, or a new version of it when something changed. */
  createJob(namespace: string, job: string, input: JobInput = {}): Promise<Job> {
    return this.request('PUT', path`/api/v1/namespaces/${namespace}/jobs/${job}`, {}, { type: 'BATCH', inputs: [], outputs: [], ...input });
  }

  /** Hides a job. A new event brings it back. */
  deleteJob(namespace: string, job: string): Promise<Job> {
    return this.request('DELETE', path`/api/v1/namespaces/${namespace}/jobs/${job}`);
  }

  /** The versions of a job, the newest one first. */
  listJobVersions(namespace: string, job: string, options: PageOptions = {}): Listing<JobVersion> {
    return this.list(path`/api/v1/namespaces/${namespace}/jobs/${job}/versions`, 'versions', options);
  }

  getJobVersion(namespace: string, job: string, version: string): Promise<JobVersion> {
    return this.get(path`/api/v1/namespaces/${namespace}/jobs/${job}/versions/${version}`);
  }

  tagJob(namespace: string, job: string, tag: string): Promise<Job> {
    return this.request('POST', path`/api/v1/namespaces/${namespace}/jobs/${job}/tags/${tag}`);
  }

  untagJob(namespace: string, job: string, tag: string): Promise<Job> {
    return this.request('DELETE', path`/api/v1/namespaces/${namespace}/jobs/${job}/tags/${tag}`);
  }

  // Runs

  /** The runs of a job, the newest one first. */
  listRuns(namespace: string, job: string, options: PageOptions = {}): Listing<Run> {
    return this.list(path`/api/v1/namespaces/${namespace}/jobs/${job}/runs`, 'runs', options);
  }

  getRun(id: string): Promise<Run> {
    return this.get(path`/api/v1/jobs/runs/${id}`);
  }

  createRun(namespace: string, job: string, input: RunInput = {}): Promise<Run> {
    const { nominalStartTime, nominalEndTime, ...rest } = input;
    return this.request('POST', path`/api/v1/namespaces/${namespace}/jobs/${job}/runs`, {}, {
      ...rest,
      nominalStartTime: timeText(nominalStartTime),
      nominalEndTime: timeText(nominalEndTime),
    });
  }

  /** Marks a run as running since a moment. The default is now. */
  startRun(id: string, at?: Timestamp): Promise<Run> {
    return this.request('POST', path`/api/v1/jobs/runs/${id}/start`, { at: timeText(at) });
  }

  completeRun(id: string, at?: Timestamp): Promise<Run> {
    return this.request('POST', path`/api/v1/jobs/runs/${id}/complete`, { at: timeText(at) });
  }

  failRun(id: string, at?: Timestamp): Promise<Run> {
    return this.request('POST', path`/api/v1/jobs/runs/${id}/fail`, { at: timeText(at) });
  }

  abortRun(id: string, at?: Timestamp): Promise<Run> {
    return this.request('POST', path`/api/v1/jobs/runs/${id}/abort`, { at: timeText(at) });
  }

  /** The facets that events have for a run, or for the job of that run. */
  getRunFacets(id: string, type: 'RUN' | 'JOB' = 'RUN'): Promise<RunFacets> {
    return this.get(path`/api/v1/jobs/runs/${id}/facets`, { type });
  }

  // Tags

  listTags(options: PageOptions = {}): Listing<Tag> {
    return this.list('/api/v1/tags', 'tags', options);
  }

  /** Creates a tag or changes its description. */
  createTag(tag: string, description?: string): Promise<Tag> {
    return this.request('PUT', path`/api/v1/tags/${tag}`, {}, { description });
  }

  // Lineage

  /** What is up and down the stream of a dataset or a job. Make its id with `datasetNode` or `jobNode`. */
  getLineage(nodeId: string, { depth }: DepthOptions = {}): Promise<Lineage> {
    return this.get('/api/v1/lineage', { nodeId, depth });
  }

  /** Trace a field, dataset or job, or pass `runNode(runId)` for one run's outputs. */
  getColumnLineage(nodeId: string, { depth, withDownstream }: ColumnLineageOptions = {}): Promise<ColumnLineageGraph> {
    return this.get('/api/v1/column-lineage', { nodeId, depth, withDownstream });
  }

  /** The runs that made the inputs of a run, and the runs before them. */
  getUpstreamRuns(runId: string, { depth }: DepthOptions = {}): Promise<UpstreamRunLineage> {
    return this.get('/api/v1/runlineage/upstream', { runId, depth });
  }

  /** The OpenLineage run events in the requested time range. */
  listEvents({ before, after, sortDirection, ...page }: EventListOptions = {}): Listing<Record<string, unknown>> {
    return this.list('/api/v1/events/lineage', 'events', page, { before: timeText(before), after: timeText(after), sortDirection });
  }

  // Search

  /** Finds datasets and jobs by a part of their name. */
  async search(text: string, options: SearchOptions = {}): Promise<readonly SearchResult[]> {
    const { results } = await this.get<{ results: readonly SearchResult[] }>('/api/v1/search', { q: text, ...options });
    return results;
  }

  /** Finds jobs by everything that events say about them. The server needs a search index. */
  searchJobs(text: string): Promise<SearchHits> {
    return this.get('/api/v2beta/search/jobs', { q: text });
  }

  /** Finds datasets by everything that events say about them. The server needs a search index. */
  searchDatasets(text: string): Promise<SearchHits> {
    return this.get('/api/v2beta/search/datasets', { q: text });
  }

  // Statistics

  /** The number of events of each type over time. */
  getEventStats({ period = 'DAY', timezone = 'UTC' }: StatsOptions = {}): Promise<readonly LineageMetric[]> {
    return this.get('/api/v1/stats/lineage-events', { period, timezone });
  }

  /** The number of jobs, datasets or sources over time. */
  getGrowthStats(of: 'jobs' | 'datasets' | 'sources', { period = 'DAY', timezone = 'UTC' }: StatsOptions = {}): Promise<readonly IntervalMetric[]> {
    return this.get(`/api/v1/stats/${of}`, { period, timezone });
  }

  /** Answers a GraphQL query. */
  async graphql<Data = Record<string, unknown>>(query: string, variables: Readonly<Record<string, unknown>> = {}): Promise<Data> {
    type Answer = { data?: Data | null; errors?: readonly { message: string }[] };
    const { data, errors = [] } = await this.request<Answer>('POST', '/api/v1-beta/graphql', {}, { query, variables });
    if (errors.length > 0 || !data) {
      const messages = errors.map(({ message }) => message);
      throw new MarquezError('GRAPHQL_ERROR', messages.join('; ') || 'The query has no result', { status: 200, errors: messages });
    }
    return data;
  }

  private get<T>(target: string, query: Query = {}): Promise<T> {
    return this.request('GET', target, query);
  }

  private list<Item>(target: string, name: string, page: PageOptions, query: Query = {}): Listing<Item> {
    const load = async (range: { limit: number; offset: number }): Promise<ItemPage<Item>> => {
      const { totalCount, [name]: items } = await this.get<{ totalCount?: number } & Record<string, unknown>>(target, { ...query, ...range });
      return { items: items as Item[], totalCount };
    };
    return new Listing(load, page, this.options.signal);
  }

  private async request<T>(method: string, target: string, query: Query = {}, body?: unknown): Promise<T> {
    const { apiKey, headers, timeout = 30_000 } = this.options;
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) params.append(name, String(one));
    }
    const request = {
      method,
      headers: {
        Accept: 'application/json',
        ...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
        ...headers,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const { status, text } = await this.exchange(`${this.base}${target}${params.size > 0 ? `?${params}` : ''}`, request, timeout);
    if (status < 200 || status > 299) throw MarquezError.of(status, text);
    if (text === '') return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new MarquezError('SERVER_ERROR', `${this.base} did not answer with JSON. Is it a Marquez server?`, { status, cause: error });
    }
  }

  private async exchange(url: string, request: RequestInit, timeout: number): Promise<{ readonly status: number; readonly text: string }> {
    const { signal } = this.options;
    signal?.throwIfAborted();
    const controller = new AbortController();
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason as Error), { once: true });
    });
    const stop = (): void => controller.abort(signal!.reason);
    signal?.addEventListener('abort', stop, { once: true });
    const late = new MarquezError('TIMEOUT', `${request.method} ${url} had no answer after ${timeout} ms`);
    const timer = timeout > 0 ? setTimeout(() => controller.abort(late), timeout) : undefined;
    try {
      const exchange = this.send(new Request(url, { ...request, signal: controller.signal })).then(async (response) => ({
        status: response.status,
        text: await responseText(response, controller.signal),
      }));
      return await Promise.race([exchange, stopped]);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw new MarquezError('NETWORK_ERROR', `${request.method} ${url} failed: ${reasonOf(error)}`, { cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      // A request that ended does not wait for this any more.
      stopped.catch(() => undefined);
    }
  }
}

/** A custom fetch can return a live body even after its request was canceled. */
async function responseText(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const cancel = (): void => { void reader.cancel(signal.reason).catch(() => undefined); };
  const decoder = new TextDecoder();
  let text = '';
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** Node.js hides the reason of a failed connection in the cause of the error. */
function reasonOf(error: unknown): string {
  const { cause, message } = error as { cause?: { message?: string; code?: string }; message?: string };
  return cause?.message || cause?.code || message || String(error);
}
