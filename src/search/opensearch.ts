import { isStreamingJob } from '../openlineage/event.ts';
import type { EventDataset, RunEvent, RunFacets } from '../openlineage/event.ts';
import { runUuidOf } from '../openlineage/ingest.ts';
import { isJsonObject, parseJson, rawNumber, stringifyJson, withoutNulls } from '../util/json.ts';
import type { Json, JsonObject, RawNumber } from '../util/json.ts';
import { momentOf } from '../util/time.ts';
import type { SearchHits, SearchIndex } from './search-index.ts';

export interface OpenSearchOptions {
  /** For example `http://localhost:9200`. */
  readonly url: string;
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  /** How long to wait for an answer in milliseconds. The default is 30,000. */
  readonly timeout?: number | undefined;
}

const DATASET_FIELDS = [
  'run_id',
  'name',
  'namespace',
  'facets.schema.fields.name',
  'facets.schema.fields.type',
  'facets.columnLineage.fields.*.inputFields.name',
  'facets.columnLineage.fields.*.inputFields.namespace',
  'facets.columnLineage.fields.*.inputFields.field',
  'facets.columnLineage.fields.*.transformationDescription',
  'facets.columnLineage.fields.*.transformationType',
];
const JOB_FIELDS = [
  'facets.sql.query',
  'facets.sourceCode.sourceCode',
  'facets.sourceCode.language',
  'runFacets.processing_engine.name',
  'run_id',
  'name',
  'namespace',
  'type',
];

/** Seconds since 1970, which is how these documents have times. */
function epochNumber(time: string): RawNumber {
  const { seconds, nanos } = momentOf(time);
  return rawNumber(`${seconds}.${String(nanos).padStart(9, '0')}`);
}

function runFacets(facets: RunFacets | null): object | null {
  if (!facets?.nominalTime) return facets;
  const { nominalStartTime, nominalEndTime, ...rest } = facets.nominalTime;
  const nominalTime = {
    ...rest,
    nominalStartTime: epochNumber(nominalStartTime),
    nominalEndTime: nominalEndTime === null ? null : epochNumber(nominalEndTime),
  };
  return { ...facets, nominalTime };
}

const toDocument = (event: RunEvent, rest: Readonly<Record<string, unknown>>): object => ({
  run_id: runUuidOf(event.run.runId),
  eventType: event.eventType,
  ...rest,
});

const jobDocument = (event: RunEvent): object =>
  toDocument(event, {
    name: event.job.name,
    type: isStreamingJob(event.job) ? 'STREAM' : 'BATCH',
    namespace: event.job.namespace,
    facets: event.job.facets,
    runFacets: runFacets(event.run.facets),
  });

const datasetDocument = (event: RunEvent, { name, namespace, facets, inputFacets, outputFacets }: EventDataset): object =>
  toDocument(event, { name, namespace, facets, inputFacets, outputFacets });

/** Searches with OpenSearch or a server that speaks the same protocol. It fills the indices `jobs` and `datasets`. */
export class OpenSearch implements SearchIndex {
  private readonly url: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly timeout: number;

  constructor({ url, username, password, timeout = 30_000 }: OpenSearchOptions) {
    this.url = url.replace(/\/+$/, '');
    this.timeout = timeout;
    const token = username === undefined ? undefined : base64(`${username}:${password ?? ''}`);
    this.headers = token === undefined ? {} : { Authorization: `Basic ${token}` };
  }

  /** Whether the server answers. */
  async ping(): Promise<boolean> {
    try {
      await this.send('HEAD', '/');
      return true;
    } catch {
      return false;
    }
  }

  async index(event: RunEvent): Promise<void> {
    const datasets = [...(event.inputs ?? []), ...(event.outputs ?? [])];
    // One after the other, because the last document of a dataset counts.
    for (const dataset of datasets) {
      await this.put('datasets', `DATASET:${dataset.namespace}:${dataset.name}`, datasetDocument(event, dataset));
    }
    await this.put('jobs', `JOB:${event.job.namespace}:${event.job.name}`, jobDocument(event));
  }

  searchJobs(query: string): Promise<SearchHits> {
    return this.search('jobs', JOB_FIELDS, query);
  }

  searchDatasets(query: string): Promise<SearchHits> {
    return this.search('datasets', DATASET_FIELDS, query);
  }

  private async put(index: string, id: string, document: object): Promise<void> {
    await this.send('PUT', `/${index}/_doc/${encodeURIComponent(id)}`, withoutNulls(document as JsonObject));
  }

  private async search(index: string, fields: readonly string[], query: string): Promise<SearchHits> {
    const answer = await this.send('POST', `/${index}/_search`, {
      query: { multi_match: { query, type: 'phrase_prefix', fields, operator: 'or' } },
      highlight: { fields: Object.fromEntries(fields.map((field) => [field, { type: 'plain' }])) },
    });
    const { hits } = isJsonObject(answer) && isJsonObject(answer['hits']) ? answer['hits'] : {};
    const found = Array.isArray(hits) ? hits.filter(isJsonObject) : [];
    return {
      hits: found.map((hit) => (isJsonObject(hit['_source']) ? hit['_source'] : {})),
      highlights: found.map((hit) => (isJsonObject(hit['highlight']) ? (hit['highlight'] as Record<string, string[]>) : {})),
    };
  }

  private async send(method: string, path: string, body?: Json): Promise<Json> {
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: { ...this.headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? null : stringifyJson(body),
      signal: AbortSignal.timeout(this.timeout),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`OpenSearch answered ${method} ${path} with status ${response.status}: ${text.slice(0, 500)}`);
    return text === '' ? null : parseJson(text);
  }
}

/** The text as Base64 of its UTF-8 bytes. */
const base64 = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
