import { JsonMappingError, ValidationError } from '../util/errors.ts';
import { describeJson, isJsonObject, scalarText, setKey, withoutNulls } from '../util/json.ts';
import type { Json, JsonObject } from '../util/json.ts';
import { epochSeconds, formatEventTime, parseEventTime } from '../util/time.ts';
import { isUri } from '../util/uri.ts';

/** Members of a model that are not described by a type are kept as they were sent. */
interface Open {
  readonly [key: string]: unknown;
}

export interface EventFacet extends Open {
  readonly _producer: string;
  readonly _schemaURL: string;
}

export interface NominalTimeRunFacet extends EventFacet {
  readonly nominalStartTime: string;
  readonly nominalEndTime: string | null;
}

export interface ParentRunFacet extends EventFacet {
  readonly run: { readonly runId: string };
  readonly job: { readonly namespace: string; readonly name: string };
}

export interface RunFacets extends Open {
  readonly nominalTime: NominalTimeRunFacet | null;
  readonly parent: ParentRunFacet | null;
}

export interface JobFacets extends Open {
  readonly documentation: (EventFacet & { readonly description: string }) | null;
  readonly sourceCodeLocation: (EventFacet & { readonly type: string | null; readonly url: string | null }) | null;
  readonly sql: (EventFacet & { readonly query: string }) | null;
  readonly jobType:
    | (EventFacet & { readonly processingType: string; readonly integration: string; readonly jobType: string })
    | null;
}

export interface SchemaField extends Open {
  readonly name: string;
  readonly type: string | null;
  readonly description: string | null;
}

export interface SymlinkIdentifier extends Open {
  readonly namespace: string;
  readonly name: string;
  readonly type: string | null;
}

export interface ColumnLineageOutput extends Open {
  readonly inputFields: readonly (({ readonly namespace: string | null; readonly name: string | null; readonly field: string | null } & Open) | null)[] | null;
  readonly transformationDescription: string | null;
  readonly transformationType: string | null;
}

export interface DatasetFacets extends Open {
  readonly documentation: (EventFacet & { readonly description: string }) | null;
  readonly schema: (EventFacet & { readonly fields: readonly SchemaField[] | null }) | null;
  readonly dataSource: (EventFacet & { readonly name: string | null; readonly uri: string | null }) | null;
  readonly description: string | null;
  readonly lifecycleStateChange: (EventFacet & { readonly lifecycleStateChange: string | null }) | null;
  readonly columnLineage: (EventFacet & { readonly fields: Readonly<Record<string, ColumnLineageOutput | null>> | null }) | null;
  readonly symlinks: (EventFacet & { readonly identifiers: readonly SymlinkIdentifier[] | null }) | null;
}

export interface EventDataset extends Open {
  readonly namespace: string;
  readonly name: string;
  readonly facets: DatasetFacets | null;
  readonly inputFacets: JsonObject | null;
  readonly outputFacets: JsonObject | null;
}

export interface EventJob extends Open {
  readonly namespace: string;
  readonly name: string;
  readonly facets: JobFacets | null;
}

export interface EventRun extends Open {
  readonly runId: string;
  readonly facets: RunFacets | null;
}

interface CommonEvent extends Open {
  /** UTC, as text: `2024-01-02T03:04:05.12Z`. */
  readonly eventTime: string;
  readonly producer: string;
}

export interface RunEvent extends CommonEvent {
  readonly eventType: string | null;
  readonly run: EventRun;
  readonly job: EventJob;
  readonly inputs: readonly EventDataset[] | null;
  readonly outputs: readonly EventDataset[] | null;
  readonly schemaURL: string | null;
}

export interface DatasetEvent extends CommonEvent {
  readonly dataset: EventDataset;
  readonly schemaURL: string;
}

export interface JobEvent extends CommonEvent {
  readonly job: EventJob;
  readonly inputs: readonly EventDataset[] | null;
  readonly outputs: readonly EventDataset[] | null;
  readonly schemaURL: string;
}

export type OpenLineageEvent =
  | { readonly kind: 'run'; readonly event: RunEvent }
  | { readonly kind: 'dataset'; readonly event: DatasetEvent }
  | { readonly kind: 'job'; readonly event: JobEvent };

type Kind = 'string' | 'uri' | 'time' | 'any' | Shape | { readonly list: Shape } | { readonly map: Shape };

interface Shape {
  readonly members: Readonly<Record<string, Kind>>;
  readonly required: ReadonlySet<string>;
  readonly aliases?: Readonly<Record<string, string>>;
}

/** Describes a model. A `!` after a member's name marks it as required. */
function shape(members: Readonly<Record<string, Kind>>, aliases?: Readonly<Record<string, string>>): Shape {
  const required = new Set<string>();
  const clean: Record<string, Kind> = {};
  for (const [key, kind] of Object.entries(members)) {
    const name = key.replace(/!$/, '');
    if (name !== key) required.add(name);
    clean[name] = kind;
  }
  return { members: clean, required, ...(aliases ? { aliases } : {}) };
}

const facet = (members: Readonly<Record<string, Kind>>): Shape =>
  shape({ '_producer!': 'uri', '_schemaURL!': 'uri', ...members });

const RUN_FACETS = shape(
  {
    nominalTime: facet({ 'nominalStartTime!': 'time', nominalEndTime: 'time' }),
    parent: facet({ 'run!': shape({ 'runId!': 'string' }), 'job!': shape({ 'namespace!': 'string', 'name!': 'string' }) }),
  },
  { parentRun: 'parent' },
);

const JOB_FACETS = shape({
  documentation: facet({ 'description!': 'string' }),
  sourceCodeLocation: facet({ type: 'string', url: 'string' }),
  sql: facet({ 'query!': 'string' }),
  jobType: facet({ 'processingType!': 'string', 'integration!': 'string', 'jobType!': 'string' }),
});

const DATASET_FACETS = shape({
  documentation: facet({ 'description!': 'string' }),
  schema: facet({ fields: { list: shape({ 'name!': 'string', type: 'string', description: 'string' }) } }),
  dataSource: facet({ name: 'string', uri: 'string' }),
  description: 'string',
  lifecycleStateChange: facet({ lifecycleStateChange: 'string' }),
  columnLineage: facet({
    fields: {
      map: shape({
        inputFields: { list: shape({ namespace: 'string', name: 'string', field: 'string' }) },
        transformationDescription: 'string',
        transformationType: 'string',
      }),
    },
  }),
  symlinks: facet({ identifiers: { list: shape({ 'namespace!': 'string', 'name!': 'string', type: 'string' }) } }),
});

const ANY_FACETS = shape({});

const JOB = shape({ 'namespace!': 'string', 'name!': 'string', facets: JOB_FACETS });
const RUN = shape({ 'runId!': 'string', facets: RUN_FACETS });
const DATASET = shape({
  'namespace!': 'string',
  'name!': 'string',
  facets: DATASET_FACETS,
  inputFacets: ANY_FACETS,
  outputFacets: ANY_FACETS,
});

const RUN_EVENT = shape({
  eventType: 'string',
  'eventTime!': 'time',
  'run!': RUN,
  'job!': JOB,
  inputs: { list: DATASET },
  outputs: { list: DATASET },
  'producer!': 'string',
  schemaURL: 'uri',
});
const DATASET_EVENT = shape({ 'eventTime!': 'time', 'dataset!': DATASET, 'producer!': 'string', 'schemaURL!': 'uri' });
const JOB_EVENT = shape({
  'eventTime!': 'time',
  'job!': JOB,
  inputs: { list: DATASET },
  outputs: { list: DATASET },
  'producer!': 'string',
  'schemaURL!': 'uri',
});

const where = (path: string): string => (path === '' ? 'The event' : `'${path}'`);

class Reader {
  readonly errors: string[] = [];

  read(kind: Kind, value: Json, path: string): Json {
    if (value === null || kind === 'any') return value;
    if (typeof kind === 'string') return this.scalar(kind, value, path);
    if ('list' in kind) {
      if (!Array.isArray(value)) throw new JsonMappingError(`${where(path)} must be an array, not ${describeJson(value)}`);
      return value.map((item: Json, index) => {
        if (item === null) this.errors.push(`${path}[${index}] must not be null`);
        return this.read(kind.list, item, `${path}[${index}]`);
      });
    }
    if (!isJsonObject(value)) throw new JsonMappingError(`${where(path)} must be an object, not ${describeJson(value)}`);
    const prefix = path === '' ? '' : `${path}.`;
    const out: Record<string, Json> = {};
    if ('map' in kind) {
      for (const key of Object.keys(value)) setKey(out, key, this.read(kind.map, value[key] ?? null, prefix + key));
      return out;
    }
    const sent: Record<string, Json> = {};
    const others: [string, Json][] = [];
    for (const key of Object.keys(value)) {
      const name = kind.aliases?.[key] ?? key;
      if (Object.hasOwn(kind.members, name)) sent[name] = value[key] ?? null;
      else others.push([key, value[key] ?? null]);
    }
    for (const [name, member] of Object.entries(kind.members)) {
      const item = sent[name] ?? null;
      if (item === null && kind.required.has(name)) this.errors.push(`${prefix}${name} must not be null`);
      out[name] = this.read(member, item, prefix + name);
    }
    for (const [key, item] of others) setKey(out, key, item);
    return out;
  }

  private scalar(kind: 'string' | 'uri' | 'time', value: Json, path: string): string {
    const text = scalarText(value);
    if (text === undefined) throw new JsonMappingError(`${where(path)} must be a string, not ${describeJson(value)}`);
    if (kind === 'uri' && !isUri(text)) throw new JsonMappingError(`${where(path)} is not a valid URI: '${text}'`);
    if (kind !== 'time') return text;
    const moment = typeof value === 'string' ? parseEventTime(text) : typeof value === 'boolean' ? undefined : epochSeconds(text);
    if (moment === undefined) throw new JsonMappingError(`${where(path)} is not a valid ISO 8601 date and time: '${text}'`);
    return formatEventTime(moment);
  }
}

function eventShape(schemaUrl: Json | undefined): [OpenLineageEvent['kind'], Shape] {
  const text = scalarText(schemaUrl ?? null) ?? '';
  switch (text.slice(text.lastIndexOf('/') + 1)) {
    case 'DatasetEvent':
      return ['dataset', DATASET_EVENT];
    case 'JobEvent':
      return ['job', JOB_EVENT];
    default:
      return ['run', RUN_EVENT];
  }
}

/**
 * Reads an OpenLineage event. The schema URL tells its type; without one it is a run event. Throws a
 * `JsonMappingError` when a member has the wrong type and a `ValidationError` when a required one is missing.
 */
export function readEvent(body: Json, strictRunEvents = false): OpenLineageEvent {
  if (body === null) throw new ValidationError(['The request body must not be null']);
  if (!isJsonObject(body)) throw new JsonMappingError(`The event must be an object, not ${describeJson(body)}`);
  const [kind, eventModel] = eventShape(body['schemaURL']);
  const reader = new Reader();
  const event = reader.read(eventModel, body, '');
  if (strictRunEvents && kind === 'run') {
    const type = body['eventType'];
    if (typeof type !== 'string' || !['START', 'RUNNING', 'COMPLETE', 'ABORT', 'FAIL', 'OTHER'].includes(type)) {
      reader.errors.push('eventType must be START, RUNNING, COMPLETE, ABORT, FAIL or OTHER');
    }
    const run = body['run'];
    const id = run && isJsonObject(run) ? run['runId'] : undefined;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      reader.errors.push('run.runId must be a UUID');
    }
  }
  if (reader.errors.length > 0) throw new ValidationError(reader.errors);
  return { kind, event } as unknown as OpenLineageEvent;
}

/** Reads a stored run event with all members of the model, also those that are `null`. */
export function readStoredRunEvent(event: Json): Json {
  return new Reader().read(RUN_EVENT, event, '');
}

/** The event as it is stored: `null` members are left out. */
export function storedEvent(event: OpenLineageEvent['event']): Json {
  return withoutNulls(event as unknown as Json);
}

export function isStreamingJob(job: EventJob): boolean {
  return job.facets?.jobType?.processingType.toUpperCase() === 'STREAMING';
}

/** A streaming job that ended and names no datasets keeps the ones it had. */
export function isEndOfStreamWithoutDatasets(event: RunEvent): boolean {
  const type = event.eventType?.toUpperCase();
  return (
    (type === 'COMPLETE' || type === 'FAIL') && isStreamingJob(event.job) && !event.inputs?.length && !event.outputs?.length
  );
}
