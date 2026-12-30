import type { Queryable } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import { stringifyJson, withoutNulls } from '../util/json.ts';
import type { Json, JsonObject } from '../util/json.ts';
import { now } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import type { Uuid } from '../util/uuid.ts';

/** Facets by name. */
export type Facets = Record<string, Json>;

function entries(facets: object): [name: string, value: Json][] {
  return Object.entries(withoutNulls(facets as JsonObject) as Facets);
}

const toDocument = (name: string, value: Json): string => stringifyJson({ [name]: value });

export type DatasetFacetType = 'DATASET' | 'INPUT' | 'OUTPUT' | 'UNKNOWN';

const DATASET_FACET_TYPES: Readonly<Record<string, DatasetFacetType>> = {
  documentation: 'DATASET',
  description: 'DATASET',
  schema: 'DATASET',
  datasource: 'DATASET',
  lifecyclestatechange: 'DATASET',
  version: 'DATASET',
  columnlineage: 'DATASET',
  ownership: 'DATASET',
  inputstatistics: 'INPUT',
  dataqualitymetrics: 'INPUT',
  dataqualityassertions: 'INPUT',
  outputstatistics: 'OUTPUT',
};

function datasetFacetType(name: string): DatasetFacetType {
  const key = name.toLowerCase();
  return Object.hasOwn(DATASET_FACET_TYPES, key) ? DATASET_FACET_TYPES[key]! : 'UNKNOWN';
}

export interface DatasetFacetSet {
  readonly datasetUuid: Uuid;
  readonly versionUuid: Uuid;
  /** Leave it out to find the type of each facet by its name. */
  readonly type?: DatasetFacetType;
  readonly facets: object | null;
  readonly reference?: boolean | undefined;
}

const INSERT_DATASET_FACETS = sql`
  INSERT INTO dataset_facets (
    created_at, dataset_uuid, dataset_version_uuid, run_uuid, lineage_event_time, lineage_event_type, type, name, facet
  )
  SELECT :now, f.dataset_uuid, f.version_uuid, :runUuid, :eventTime, :eventType, f.type, f.name, f.facet::jsonb
  FROM unnest(:datasets::uuid[], :versions::uuid[], :types::text[], :names::text[], :facets::text[])
    AS f (dataset_uuid, version_uuid, type, name, facet)`;

export async function insertDatasetFacets(
  db: Queryable,
  sets: readonly DatasetFacetSet[],
  event: { runUuid: Uuid | null; time: Instant; type: string | null },
): Promise<void> {
  const rows = sets.flatMap((set) => entries(set.facets ?? {})
    .filter(([name]) => !set.reference || datasetFacetType(name) !== 'DATASET')
    .map(([name, value]) => ({ set, name, value })));
  if (rows.length === 0) return;
  await INSERT_DATASET_FACETS.run(db, {
    now: now(),
    runUuid: event.runUuid,
    eventTime: event.time,
    eventType: event.type,
    datasets: arrayLiteral(rows.map(({ set }) => set.datasetUuid)),
    versions: arrayLiteral(rows.map(({ set }) => set.versionUuid)),
    types: arrayLiteral(rows.map(({ set, name }) => set.type ?? datasetFacetType(name))),
    names: arrayLiteral(rows.map(({ name }) => name)),
    facets: arrayLiteral(rows.map(({ name, value }) => toDocument(name, value))),
  });
}

const INSERT_JOB_FACETS = sql`
  INSERT INTO job_facets (
    created_at, job_uuid, run_uuid, job_version_uuid, lineage_event_time, lineage_event_type, name, facet
  )
  SELECT :now, :jobUuid, :runUuid, :jobVersionUuid, :eventTime, :eventType, f.name, f.facet::jsonb
  FROM unnest(:names::text[], :facets::text[]) AS f (name, facet)`;

export async function insertJobFacets(
  db: Queryable,
  facets: object | null,
  target: { jobUuid: Uuid; runUuid: Uuid | null; jobVersionUuid: Uuid | null; eventTime: Instant; eventType: string | null },
): Promise<void> {
  const rows = entries(facets ?? {});
  if (rows.length === 0) return;
  await INSERT_JOB_FACETS.run(db, {
    now: now(),
    ...target,
    names: arrayLiteral(rows.map(([name]) => name)),
    facets: arrayLiteral(rows.map(([name, value]) => toDocument(name, value))),
  });
}

const SPARK_UNKNOWN = 'spark_unknown';
const SPARK_LOGICAL_PLAN = 'spark.logicalplan';

const RUN_FACET_EXISTS = sql`SELECT EXISTS (SELECT 1 FROM run_facets WHERE name = :name AND run_uuid = :runUuid)`;
const INSERT_RUN_FACETS = sql`
  INSERT INTO run_facets (created_at, run_uuid, lineage_event_time, lineage_event_type, name, facet)
  SELECT :now, :runUuid, :eventTime, :eventType, f.name, f.facet::jsonb
  FROM unnest(:names::text[], :facets::text[]) AS f (name, facet)`;

/** Stores run facets. Spark's logical plan is large and stays the same, so it is stored once per run. */
export async function insertRunFacets(
  db: Queryable,
  facets: object | null,
  target: { runUuid: Uuid; eventTime: Instant; eventType: string | null },
): Promise<void> {
  const rows: [string, Json][] = [];
  for (const [name, value] of entries(facets ?? {})) {
    const key = name.toLowerCase();
    if (key === SPARK_UNKNOWN) continue;
    if (key === SPARK_LOGICAL_PLAN && (await RUN_FACET_EXISTS.exists(db, { name, runUuid: target.runUuid }))) continue;
    rows.push([name, value]);
  }
  if (rows.length === 0) return;
  await INSERT_RUN_FACETS.run(db, {
    now: now(),
    runUuid: target.runUuid,
    eventTime: target.eventTime,
    eventType: target.eventType ?? '',
    names: arrayLiteral(rows.map(([name]) => name)),
    facets: arrayLiteral(rows.map(([name, value]) => toDocument(name, value))),
  });
}

/**
 * An SQL expression for the facets that `source` selects, as one JSON object by name. When a facet was sent more
 * than once, the one of the latest event counts. `source` is what follows `FROM`, with the alias `f`.
 */
export const latestFacets = (source: string): string => `(
  SELECT json_object_agg(l.name, l.facet -> l.name)
  FROM (SELECT DISTINCT ON (f.name) f.name, f.facet FROM ${source} ORDER BY f.name, f.lineage_event_time DESC, f.created_at DESC) l
)`;
