import type { Queryable, Row } from '../db/driver.ts';
import { sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import type { Dataset, DatasetType, DatasetVersion, Facets, Field } from '../model.ts';
import { toUrl } from '../util/uri.ts';
import type { Uuid } from '../util/uuid.ts';
import { findColumnLineage } from './column-lineage.ts';
import { latestFacets } from './facets.ts';
import { instant, instantOrNull, isTrue, jsonObject, jsonObjects, list, text, textOrNull } from './rows.ts';
import { findRuns } from './run-reader.ts';

/** Finds a dataset by one of its names. Every name is unique within its namespace. */
const BY_NAME = `
  FROM dataset_symlinks l
  INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
  INNER JOIN datasets d ON d.uuid = l.dataset_uuid
  WHERE n.name = :namespace AND l.name = :name AND d.is_hidden IS FALSE`;

const FIND_ROW = sql`SELECT d.* ${BY_NAME}`;

export function findDatasetRow(db: Queryable, namespace: string, name: string): Promise<Row | undefined> {
  return FIND_ROW.first(db, { namespace, name });
}

const EXISTS = sql`SELECT EXISTS (SELECT 1 ${BY_NAME})`;

export function datasetExists(db: Queryable, namespace: string, name: string): Promise<boolean> {
  return EXISTS.exists(db, { namespace, name });
}

const FIELD_EXISTS = sql`
  SELECT EXISTS (SELECT 1 FROM dataset_fields f WHERE f.name = :field AND f.dataset_uuid IN (SELECT d.uuid ${BY_NAME}))`;

export function datasetFieldExists(db: Queryable, namespace: string, name: string, field: string): Promise<boolean> {
  return FIELD_EXISTS.exists(db, { namespace, name, field });
}

const FACETS_OF_DATASETS = `f.type ILIKE ANY (ARRAY['dataset', 'unknown', 'input'])`;
const TAGGED = `
  tagged AS (
    SELECT m.dataset_uuid, array_agg(t.name ORDER BY t.name) AS tags
    FROM datasets_tag_mapping m INNER JOIN tags t ON t.uuid = m.tag_uuid
    WHERE m.dataset_uuid IN (SELECT uuid FROM page)
    GROUP BY m.dataset_uuid
  )`;
// The fragment is there when several versions have the same location.
const schemaLocationOf = (version: string): string => `(
  SELECT replace(s.schema_location, '#' || s.dataset_version_uuid, '')
  FROM stream_versions s WHERE s.dataset_version_uuid = ${version} LIMIT 1
) AS schema_location`;

/** Selects datasets with everything that belongs to them. `page` yields their ids, shown names and positions. */
const select = (page: string): Statement => sql`
  WITH page (uuid, shown_namespace, shown_name, position) AS MATERIALIZED (${page}),
  ${TAGGED},
  current_fields AS (
    SELECT m.dataset_version_uuid, f.*
    FROM datasets d
    INNER JOIN dataset_versions_field_mapping m ON m.dataset_version_uuid = d.current_version_uuid
    INNER JOIN dataset_fields f ON f.uuid = m.dataset_field_uuid
    WHERE d.uuid IN (SELECT uuid FROM page)
  ),
  tagged_fields AS (
    SELECT m.dataset_field_uuid, json_agg(t.name ORDER BY t.name) AS tags
    FROM dataset_fields_tag_mapping m INNER JOIN tags t ON t.uuid = m.tag_uuid
    WHERE m.dataset_field_uuid IN (SELECT uuid FROM current_fields)
    GROUP BY m.dataset_field_uuid
  )
  SELECT d.*, p.shown_namespace, p.shown_name, v.fields AS version_fields, v.lifecycle_state, tagged.tags,
    ${schemaLocationOf('d.current_version_uuid')},
    ${latestFacets(`dataset_facets f WHERE f.dataset_version_uuid = d.current_version_uuid AND ${FACETS_OF_DATASETS}`)} AS facets,
    (
      SELECT json_agg(json_build_object('name', f.name, 'type', f.type, 'tags', t.tags, 'description', f.description)
        ORDER BY f.created_at, f.name, f.uuid)
      FROM current_fields f LEFT JOIN tagged_fields t ON t.dataset_field_uuid = f.uuid
      WHERE f.dataset_version_uuid = d.current_version_uuid
    ) AS fields
  FROM page p
  INNER JOIN datasets d ON d.uuid = p.uuid
  LEFT JOIN dataset_versions v ON v.uuid = d.current_version_uuid
  LEFT JOIN tagged ON tagged.dataset_uuid = d.uuid
  ORDER BY p.position`;

/** Reads fields from a JSON column. */
export function toFields(row: Row, column: string): Field[] {
  return jsonObjects(row, column).map((field) => ({
    name: String(field['name']),
    type: (field['type'] as string | null | undefined) ?? null,
    tags: (field['tags'] as readonly string[] | null | undefined) ?? [],
    description: (field['description'] as string | null | undefined) ?? null,
  }));
}

/** Puts fields into the order of the schema that they were sent with. */
function inSchemaOrder(fields: readonly Field[], schema: readonly Field[]): Field[] {
  const position = new Map(schema.map((field, index) => [`${field.name}\u0000${field.type}`, index]).reverse() as [string, number][]);
  const positionOf = (field: Field): number => position.get(`${field.name}\u0000${field.type}`) ?? schema.length;
  return [...fields].sort((a, b) => positionOf(a) - positionOf(b));
}

const schemaLocation = (row: Row): { schemaLocation?: string | null } =>
  row['type'] === 'STREAM' ? { schemaLocation: toUrl(row['schema_location'] ?? '') } : {};

interface FoundDataset {
  readonly uuid: Uuid;
  readonly dataset: Dataset;
}

function toFoundDataset(row: Row): FoundDataset {
  const namespace = text(row, 'shown_namespace');
  const name = text(row, 'shown_name');
  return {
    uuid: text(row, 'uuid'),
    dataset: {
      id: { namespace, name },
      type: text(row, 'type') as DatasetType,
      name,
      physicalName: text(row, 'physical_name'),
      createdAt: instant(row, 'created_at'),
      updatedAt: instant(row, 'updated_at'),
      namespace,
      sourceName: text(row, 'source_name'),
      fields: inSchemaOrder(toFields(row, 'fields'), toFields(row, 'version_fields')),
      tags: list(row, 'tags'),
      lastModifiedAt: instantOrNull(row, 'last_modified_at'),
      lastLifecycleState: textOrNull(row, 'lifecycle_state'),
      description: textOrNull(row, 'description'),
      currentVersion: textOrNull(row, 'current_version_uuid'),
      columnLineage: null,
      facets: jsonObject(row, 'facets') as Facets,
      ...schemaLocation(row),
      deleted: isTrue(row, 'is_deleted'),
    },
  };
}

async function withColumnLineage(db: Queryable, found: readonly FoundDataset[]): Promise<Dataset[]> {
  // Keep the summary on the version read above, even when another run publishes between queries.
  const lineage = await findColumnLineage(db, found.flatMap(({ dataset }) => dataset.currentVersion ?? []));
  return found.map(({ uuid, dataset }) => ({ ...dataset, columnLineage: lineage.get(uuid) ?? null }));
}

const FIND = select(`SELECT d.uuid, n.name, l.name, 1 ${BY_NAME}`);

/** Finds a dataset by its name or an alias. */
export async function findDataset(db: Queryable, namespace: string, name: string): Promise<Dataset | undefined> {
  const row = await FIND.first(db, { namespace, name });
  return row && toFoundDataset(row).dataset;
}

export async function findDatasetWithColumnLineage(db: Queryable, namespace: string, name: string): Promise<Dataset | undefined> {
  const row = await FIND.first(db, { namespace, name });
  return row && (await withColumnLineage(db, [toFoundDataset(row)]))[0];
}

const IN_NAMESPACE = `
  FROM namespaces n
  INNER JOIN dataset_symlinks l ON l.namespace_uuid = n.uuid
  INNER JOIN datasets d ON d.uuid = l.dataset_uuid
  WHERE n.name = :namespace AND d.is_hidden IS FALSE`;
const LIST = select(`
  SELECT d.uuid, n.name, l.name, row_number() OVER (ORDER BY l.name)
  ${IN_NAMESPACE} ORDER BY l.name LIMIT :limit OFFSET :offset`);

/** Lists the datasets of a namespace by name. */
export async function listDatasets(db: Queryable, namespace: string, limit: number, offset: number): Promise<Dataset[]> {
  return withColumnLineage(db, (await LIST.all(db, { namespace, limit, offset })).map(toFoundDataset));
}

const COUNT = sql`SELECT count(*) ${IN_NAMESPACE}`;

export function countDatasets(db: Queryable, namespace: string): Promise<number> {
  return COUNT.count(db, { namespace });
}

const versions = (picked: string, facetFilter: string): Statement => sql`
  WITH picked AS MATERIALIZED (${picked}),
  page AS (SELECT DISTINCT dataset_uuid AS uuid FROM picked),
  ${TAGGED}
  SELECT v.*, d.type, l.name, n.name AS dataset_namespace, d.physical_name, d.source_name, d.description, tagged.tags,
    ${schemaLocationOf('v.uuid')},
    ${latestFacets(`dataset_facets f WHERE f.dataset_version_uuid = v.uuid ${facetFilter}`)} AS facets
  FROM picked v
  INNER JOIN datasets d ON d.uuid = v.dataset_uuid
  INNER JOIN dataset_symlinks l ON l.dataset_uuid = d.uuid AND l.is_primary
  INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
  LEFT JOIN tagged ON tagged.dataset_uuid = v.dataset_uuid
  WHERE d.is_hidden IS FALSE
  ORDER BY v.created_at DESC, v.uuid`;

async function toDatasetVersions(db: Queryable, rows: readonly Row[]): Promise<DatasetVersion[]> {
  const runs = await findRuns(db, rows.flatMap((row) => row['run_uuid'] ?? []));
  return rows.map((row) => {
    const namespace = text(row, 'dataset_namespace');
    const name = text(row, 'name');
    return {
      id: { namespace, name },
      type: text(row, 'type') as DatasetType,
      name,
      physicalName: text(row, 'physical_name'),
      createdAt: instant(row, 'created_at'),
      version: text(row, 'uuid'),
      namespace,
      sourceName: text(row, 'source_name'),
      fields: toFields(row, 'fields'),
      tags: list(row, 'tags'),
      lifecycleState: textOrNull(row, 'lifecycle_state'),
      description: textOrNull(row, 'description'),
      currentSchemaVersion: textOrNull(row, 'dataset_schema_version_uuid'),
      createdByRun: runs.get(row['run_uuid'] ?? '')?.run ?? null,
      facets: jsonObject(row, 'facets') as Facets,
      ...schemaLocation(row),
    };
  });
}

const FIND_VERSION = versions(
  'SELECT * FROM dataset_versions WHERE uuid = :version OR version = :version ORDER BY uuid <> :version LIMIT 1',
  '',
);

/** Finds a dataset version by its id or by the version that a run shows for it. */
export async function findDatasetVersion(db: Queryable, version: Uuid): Promise<DatasetVersion | undefined> {
  return (await toDatasetVersions(db, await FIND_VERSION.all(db, { version })))[0];
}

const LIST_VERSIONS = versions(
  `SELECT * FROM dataset_versions WHERE namespace_name = :namespace AND dataset_name = :name
  ORDER BY created_at DESC, uuid LIMIT :limit OFFSET :offset`,
  `AND ${FACETS_OF_DATASETS}`,
);

/** Lists the versions of a dataset, the newest one first. */
export async function listDatasetVersions(
  db: Queryable,
  namespace: string,
  name: string,
  limit: number,
  offset: number,
): Promise<DatasetVersion[]> {
  return toDatasetVersions(db, await LIST_VERSIONS.all(db, { namespace, name, limit, offset }));
}

const COUNT_VERSIONS = sql`SELECT count(*) FROM dataset_versions WHERE namespace_name = :namespace AND dataset_name = :name`;

export function countDatasetVersions(db: Queryable, namespace: string, name: string): Promise<number> {
  return COUNT_VERSIONS.count(db, { namespace, name });
}
