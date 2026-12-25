import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, parseNestedArray, sql } from '../db/sql.ts';
import type { ColumnLineage, ColumnLineageGraph, ColumnLineageNode, ColumnNodeData, ColumnNodeInputField, Edge } from '../model.ts';
import { datasetFieldNodeId } from '../node-id.ts';
import type { NodeId } from '../node-id.ts';
import { compareText } from '../util/names.ts';
import { now } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import type { Uuid } from '../util/uuid.ts';
import { groupBy, instantOrNull, text, textOrNull } from './rows.ts';

const LATEST = 'ORDER BY c.output_dataset_field_uuid, c.input_dataset_field_uuid, c.updated_at DESC, c.created_at DESC';
const INPUT_FIELDS = `array_agg(DISTINCT ARRAY[
    i.namespace_name, i.dataset_name, c.input_dataset_version_uuid::text, i.field_name,
    c.transformation_description, c.transformation_type
  ])`;

function toInputFields(row: Row): ColumnNodeInputField[] {
  return (parseNestedArray(text(row, 'input_fields')) as (string | null)[][]).map(
    ([namespace, dataset, datasetVersion, field, transformationDescription, transformationType]) => ({
      namespace: namespace!,
      dataset: dataset!,
      datasetVersion: datasetVersion ?? null,
      field: field!,
      transformationDescription: transformationDescription ?? null,
      transformationType: transformationType ?? null,
    }),
  );
}

const OF_DATASETS = sql`
  WITH latest AS (
    SELECT DISTINCT ON (c.output_dataset_field_uuid, c.input_dataset_field_uuid) c.*, f.dataset_uuid, f.name AS field_name
    FROM dataset_fields f INNER JOIN column_lineage c ON c.output_dataset_field_uuid = f.uuid
    WHERE f.dataset_uuid = ANY (:uuids::uuid[])
    ${LATEST}
  ),
  inputs AS (
    SELECT f.uuid, n.name AS namespace_name, l.name AS dataset_name, f.name AS field_name
    FROM dataset_fields f
    INNER JOIN dataset_symlinks l ON l.dataset_uuid = f.dataset_uuid AND l.is_primary
    INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
    WHERE f.uuid IN (SELECT input_dataset_field_uuid FROM latest)
  )
  SELECT c.dataset_uuid, c.field_name, ${INPUT_FIELDS} AS input_fields
  FROM latest c INNER JOIN inputs i ON i.uuid = c.input_dataset_field_uuid
  GROUP BY c.dataset_uuid, c.field_name
  ORDER BY c.dataset_uuid, c.field_name`;

/** The column lineage of datasets by dataset. Datasets without column lineage are left out. */
export async function findColumnLineage(db: Queryable, uuids: readonly Uuid[]): Promise<Map<Uuid, ColumnLineage[]>> {
  if (uuids.length === 0) return new Map();
  const rows = await OF_DATASETS.all(db, { uuids: arrayLiteral(uuids) });
  return new Map(
    [...groupBy(rows, (row) => text(row, 'dataset_uuid'))].map(([uuid, fields]) => [
      uuid,
      fields.map((row) => {
        const inputFields = toInputFields(row).map(({ datasetVersion: _, ...field }) => field);
        return {
          name: text(row, 'field_name'),
          inputFields,
          transformationDescription: inputFields[0]?.transformationDescription ?? null,
          transformationType: inputFields[0]?.transformationType ?? null,
        };
      }),
    ]),
  );
}

const FIELDS = 'SELECT DISTINCT f.uuid, NULL::timestamptz AS until FROM dataset_fields f';
const OF_DATASET = `
  INNER JOIN dataset_symlinks l ON l.dataset_uuid = f.dataset_uuid
  INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
  INNER JOIN datasets d ON d.uuid = f.dataset_uuid
  WHERE n.name = :namespace AND l.name = :name AND d.is_hidden IS FALSE`;
const DATASET_FIELDS = sql`${FIELDS} ${OF_DATASET}
  AND EXISTS (SELECT 1 FROM dataset_versions_field_mapping m WHERE m.dataset_field_uuid = f.uuid)`;
const DATASET_FIELD = sql`${FIELDS} ${OF_DATASET} AND f.name = :field`;
const JOB_FIELDS = sql`${FIELDS}
  INNER JOIN dataset_versions v ON v.dataset_uuid = f.dataset_uuid
  WHERE v.run_uuid = (
    SELECT r.uuid FROM runs_view r WHERE r.namespace_name = :namespace AND r.job_name = :name ORDER BY r.created_at DESC LIMIT 1
  )`;
const DATASET_VERSION_FIELDS = sql`
  SELECT DISTINCT f.uuid, v.created_at AS until
  FROM dataset_versions v
  INNER JOIN dataset_versions_field_mapping m ON m.dataset_version_uuid = v.uuid
  INNER JOIN dataset_fields f ON f.uuid = m.dataset_field_uuid
  WHERE (v.uuid = :version OR v.version = :version) AND (:field::text IS NULL OR f.name = :field)`;
const JOB_VERSION_FIELDS = sql`
  SELECT f.uuid, max(v.created_at) OVER () AS until
  FROM job_versions j
  INNER JOIN runs r ON r.job_version_uuid = j.uuid
  INNER JOIN dataset_versions v ON v.run_uuid = r.uuid
  INNER JOIN dataset_versions_field_mapping m ON m.dataset_version_uuid = v.uuid
  INNER JOIN dataset_fields f ON f.uuid = m.dataset_field_uuid
  WHERE j.uuid = :version OR j.version = :version`;

/** The fields that a node stands for, and until when their lineage counts. */
async function findStart(db: Queryable, id: NodeId): Promise<{ fields: Uuid[]; until: Instant }> {
  let rows: readonly Row[] = [];
  if (id.type !== 'run') {
    const { type, namespace, name, version } = id;
    if (type === 'job') {
      rows = version === undefined ? await JOB_FIELDS.all(db, { namespace, name }) : await JOB_VERSION_FIELDS.all(db, { version });
    } else if (version !== undefined) {
      rows = await DATASET_VERSION_FIELDS.all(db, { version, field: type === 'datasetField' ? id.field : null });
    } else {
      rows = type === 'dataset'
        ? await DATASET_FIELDS.all(db, { namespace, name })
        : await DATASET_FIELD.all(db, { namespace, name, field: id.field });
    }
  }
  const until = rows
    .map((row) => instantOrNull(row, 'until'))
    .reduce((latest, at) => (at !== null && (latest === null || compareText(at, latest) > 0) ? at : latest), null);
  return { fields: [...new Set(rows.map((row) => text(row, 'uuid')))], until: until ?? now() };
}

const EDGES = sql`
  SELECT DISTINCT ON (c.output_dataset_field_uuid, c.input_dataset_field_uuid) c.*
  FROM column_lineage c
  WHERE c.created_at <= :until
  AND (c.output_dataset_field_uuid = ANY (:outputs::uuid[]) OR c.input_dataset_field_uuid = ANY (:inputs::uuid[]))
  ${LATEST}`;

/** Walks from the fields to the fields that they are made from, and with `downstream` also in the other direction. */
async function findEdges(db: Queryable, start: readonly Uuid[], depth: number, downstream: boolean, until: Instant): Promise<Row[]> {
  const edges = new Map<string, Row>();
  const outputs = new Set<Uuid>();
  const inputs = new Set<Uuid>();
  const step = async (from: readonly Uuid[], to: readonly Uuid[]): Promise<Row[]> => {
    const up = [...new Set(from)].filter((field) => !outputs.has(field));
    const down = [...new Set(to)].filter((field) => !inputs.has(field));
    if (up.length === 0 && down.length === 0) return [];
    up.forEach((field) => outputs.add(field));
    down.forEach((field) => inputs.add(field));
    const rows = await EDGES.all(db, { until, outputs: arrayLiteral(up), inputs: arrayLiteral(down) });
    return rows.filter((row) => {
      const key = `${row['output_dataset_field_uuid']}:${row['input_dataset_field_uuid']}`;
      return !edges.has(key) && edges.set(key, row);
    });
  };
  let found = await step(start, []);
  if (downstream) {
    // A field that is not made from others starts with the fields that are made from it.
    const made = new Set(found.map((row) => text(row, 'output_dataset_field_uuid')));
    found.push(...(await step([], start.filter((field) => !made.has(field)))));
  }
  for (let level = 1; level < depth && found.length > 0; level++) {
    found = await step(
      found.map((row) => text(row, 'input_dataset_field_uuid')),
      downstream ? found.map((row) => text(row, 'output_dataset_field_uuid')) : [],
    );
  }
  return [...edges.values()];
}

const NODES = sql`
  WITH c AS (
    SELECT * FROM unnest(
      :outputVersions::uuid[], :outputs::uuid[], :inputVersions::uuid[], :inputs::uuid[],
      :descriptions::text[], :types::text[], :updated::text[]
    ) AS e (
      output_dataset_version_uuid, output_dataset_field_uuid, input_dataset_version_uuid, input_dataset_field_uuid,
      transformation_description, transformation_type, updated_at
    )
  ),
  -- NOT MATERIALIZED, so that the planner knows that there is one row for each field
  field AS NOT MATERIALIZED (
    SELECT f.uuid, n.name AS namespace_name, l.name AS dataset_name, f.name AS field_name, f.type
    FROM dataset_fields f
    INNER JOIN datasets d ON d.uuid = f.dataset_uuid
    INNER JOIN dataset_symlinks l ON l.dataset_uuid = d.uuid AND l.is_primary
    INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
    WHERE d.is_hidden IS FALSE
  )
  SELECT o.namespace_name, o.dataset_name, o.field_name, o.type, c.output_dataset_version_uuid, ${INPUT_FIELDS} AS input_fields
  FROM c
  INNER JOIN field o ON o.uuid = c.output_dataset_field_uuid
  INNER JOIN field i ON i.uuid = c.input_dataset_field_uuid
  GROUP BY o.namespace_name, o.dataset_name, o.field_name, o.type, c.output_dataset_version_uuid
  ORDER BY max(c.updated_at), c.output_dataset_version_uuid`;

async function findNodes(db: Queryable, edges: readonly Row[]): Promise<ColumnNodeData[]> {
  if (edges.length === 0) return [];
  const column = (name: string): string => arrayLiteral(edges.map((edge) => textOrNull(edge, name)));
  const rows = await NODES.all(db, {
    outputVersions: column('output_dataset_version_uuid'),
    outputs: column('output_dataset_field_uuid'),
    inputVersions: column('input_dataset_version_uuid'),
    inputs: column('input_dataset_field_uuid'),
    descriptions: column('transformation_description'),
    types: column('transformation_type'),
    updated: column('updated_at'),
  });
  return rows.map((row) => {
    const inputFields = toInputFields(row);
    return {
      namespace: text(row, 'namespace_name'),
      dataset: text(row, 'dataset_name'),
      datasetVersion: textOrNull(row, 'output_dataset_version_uuid'),
      field: text(row, 'field_name'),
      fieldType: textOrNull(row, 'type'),
      transformationDescription: inputFields[0]?.transformationDescription ?? null,
      transformationType: inputFields[0]?.transformationType ?? null,
      inputFields,
    };
  });
}

function addTo(edges: Map<string, Set<string>>, from: string, to: string): void {
  const known = edges.get(from);
  if (known) known.add(to);
  else edges.set(from, new Set([to]));
}

function toGraph(nodes: readonly ColumnNodeData[], withVersion: boolean): ColumnLineageGraph {
  const idOf = (field: ColumnNodeData | ColumnNodeInputField): string => datasetFieldNodeId(field, withVersion ? field.datasetVersion : null);
  const data = new Map<string, ColumnNodeData>();
  const madeFrom = new Map<string, Set<string>>();
  const usedFor = new Map<string, Set<string>>();
  for (const node of nodes) data.set(idOf(node), node);
  for (const node of nodes) {
    const id = idOf(node);
    for (const { transformationDescription: _, transformationType: __, ...input } of node.inputFields) {
      const inputId = datasetFieldNodeId(input, withVersion ? input.datasetVersion : null);
      if (!data.has(inputId)) {
        data.set(inputId, { ...input, fieldType: '', transformationDescription: null, transformationType: null, inputFields: [] });
      }
      addTo(madeFrom, id, inputId);
      addTo(usedFor, inputId, id);
    }
  }
  const edgesOf = (edges: Map<string, Set<string>>, id: string): Edge[] =>
    [...(edges.get(id) ?? [])].sort(compareText).map((destination) => ({ origin: id, destination }));
  const graph = [...data].map(
    ([id, node]): ColumnLineageNode => ({
      id,
      type: 'DATASET_FIELD',
      data: node,
      inEdges: edgesOf(madeFrom, id),
      outEdges: edgesOf(usedFor, id),
    }),
  );
  return { graph: graph.sort((a, b) => compareText(a.id, b.id)) };
}

export interface ColumnLineageOptions {
  /** How many steps to follow. */
  readonly depth: number;
  /** Follow the lineage also to the fields that are made from the start. */
  readonly withDownstream: boolean;
}

/** The column lineage of a dataset, a field or a job. Returns `undefined` when the node has no fields. */
export async function columnLineageOf(db: Queryable, id: NodeId, options: ColumnLineageOptions): Promise<ColumnLineageGraph | undefined> {
  const { fields, until } = await findStart(db, id);
  if (fields.length === 0) return undefined;
  const edges = await findEdges(db, fields, options.depth, options.withDownstream, until);
  return toGraph(await findNodes(db, edges), id.type !== 'run' && id.version !== undefined);
}
