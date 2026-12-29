import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, parseNestedArray, sql } from '../db/sql.ts';
import type { ColumnLineage, ColumnLineageGraph, ColumnLineageNode, ColumnNodeData, ColumnNodeInputField, Edge } from '../model.ts';
import { datasetFieldNodeId } from '../node-id.ts';
import type { NodeId } from '../node-id.ts';
import { compareText } from '../util/names.ts';
import type { Uuid } from '../util/uuid.ts';
import { groupBy, text, textOrNull } from './rows.ts';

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

const OF_VERSIONS = sql`
  SELECT f.dataset_uuid, f.name AS field_name, ${INPUT_FIELDS} AS input_fields
  FROM column_lineage c
  INNER JOIN dataset_fields f ON f.uuid = c.output_dataset_field_uuid
  INNER JOIN (
    SELECT f.uuid, n.name AS namespace_name, l.name AS dataset_name, f.name AS field_name
    FROM dataset_fields f
    INNER JOIN datasets d ON d.uuid = f.dataset_uuid AND d.is_hidden IS FALSE
    INNER JOIN dataset_symlinks l ON l.dataset_uuid = f.dataset_uuid AND l.is_primary
    INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
  ) i ON i.uuid = c.input_dataset_field_uuid
  WHERE c.output_dataset_version_uuid = ANY (:versions::uuid[])
  GROUP BY f.dataset_uuid, f.name
  ORDER BY f.dataset_uuid, f.name`;

/** The column lineage of the selected versions, grouped by dataset. */
export async function findColumnLineage(db: Queryable, versions: readonly Uuid[]): Promise<Map<Uuid, ColumnLineage[]>> {
  if (versions.length === 0) return new Map();
  const rows = await OF_VERSIONS.all(db, { versions: arrayLiteral(versions) });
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

const DATASET_FIELDS = sql`
  SELECT v.uuid AS version, f.uuid AS field
  FROM dataset_symlinks l
  INNER JOIN namespaces n ON n.uuid = l.namespace_uuid
  INNER JOIN datasets d ON d.uuid = l.dataset_uuid
  INNER JOIN dataset_versions v ON v.dataset_uuid = d.uuid
  INNER JOIN dataset_versions_field_mapping m ON m.dataset_version_uuid = v.uuid
  INNER JOIN dataset_fields f ON f.uuid = m.dataset_field_uuid
  WHERE n.name = :namespace AND l.name = :name AND d.is_hidden IS FALSE
    AND ((:version::uuid IS NULL AND v.uuid = d.current_version_uuid) OR v.uuid = :version OR v.version = :version)
    AND (:field::text IS NULL OR f.name = :field)`;

// Follow the same output versions as getRun, including earlier schemas
// recorded on this run and outputs since replaced by a later job.
const RUN_FIELDS = sql`
  SELECT v.uuid AS version, m.dataset_field_uuid AS field
  FROM dataset_versions v
  INNER JOIN datasets d ON d.uuid = v.dataset_uuid AND d.is_hidden IS FALSE
  INNER JOIN dataset_versions_field_mapping m ON m.dataset_version_uuid = v.uuid
  WHERE v.run_uuid = :runUuid`;

// A job version can be shared by several runs. Use its most recent successful batch or active stream.
const JOB_FIELDS = sql`
  WITH picked AS (
    SELECT r.uuid
    FROM jobs_view j
    INNER JOIN runs r ON r.job_uuid = j.uuid
    LEFT JOIN job_versions jv ON jv.uuid = r.job_version_uuid
    WHERE j.namespace_name = :namespace AND (j.name = :name OR :name = ANY(j.aliases))
      AND (:version::uuid IS NULL OR jv.uuid = :version OR jv.version = :version)
      AND (r.current_run_state = 'COMPLETED' OR (j.type = 'STREAM' AND r.current_run_state = 'RUNNING'))
    ORDER BY r.transitioned_at DESC NULLS LAST, r.uuid = j.current_run_uuid DESC, r.created_at DESC, r.uuid
    LIMIT 1
  ), outputs AS (
    SELECT DISTINCT ON (v.dataset_uuid) v.uuid
    FROM picked p INNER JOIN dataset_versions v ON v.run_uuid = p.uuid
    INNER JOIN datasets d ON d.uuid = v.dataset_uuid AND d.is_hidden IS FALSE
    ORDER BY v.dataset_uuid, v.uuid = d.current_version_uuid DESC, v.created_at DESC, v.uuid
  )
  SELECT o.uuid AS version, m.dataset_field_uuid AS field
  FROM outputs o INNER JOIN dataset_versions_field_mapping m ON m.dataset_version_uuid = o.uuid`;

interface VersionField {
  readonly version: Uuid;
  readonly field: Uuid;
}

async function findStart(db: Queryable, id: NodeId): Promise<VersionField[]> {
  const rows = id.type === 'run'
    ? await RUN_FIELDS.all(db, { runUuid: id.runId })
    : await (id.type === 'job' ? JOB_FIELDS : DATASET_FIELDS).all(db, {
        namespace: id.namespace, name: id.name, version: id.version ?? null, field: id.type === 'datasetField' ? id.field : null,
      });
  return rows.map(row => ({ version: text(row, 'version'), field: text(row, 'field') }));
}

// Keep the two keys together at every hop. Different runs can write the same field from different sources.
const EDGES = sql`
  SELECT c.*
  FROM unnest(:outputVersions::uuid[], :outputs::uuid[]) AS o(version, field)
  INNER JOIN column_lineage c ON c.output_dataset_version_uuid = o.version AND c.output_dataset_field_uuid = o.field
  UNION ALL
  SELECT c.*
  FROM unnest(:inputVersions::uuid[], :inputs::uuid[]) AS i(version, field)
  INNER JOIN column_lineage c ON c.input_dataset_version_uuid = i.version AND c.input_dataset_field_uuid = i.field
  INNER JOIN dataset_versions v ON v.uuid = c.output_dataset_version_uuid
  INNER JOIN datasets d ON d.uuid = v.dataset_uuid AND d.current_version_uuid = v.uuid AND d.is_hidden IS FALSE`;

function unseen(fields: readonly VersionField[], seen: Set<string>): VersionField[] {
  return fields.filter(({ version, field }) => {
    const key = `${version}:${field}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Walk upstream through the versions actually read, and downstream through their published consumers. */
async function findEdges(db: Queryable, start: readonly VersionField[], depth: number, downstream: boolean): Promise<Row[]> {
  const edges = new Map<string, Row>();
  const outputs = new Set<string>();
  const inputs = new Set<string>();
  let up = unseen(start, outputs);
  let down = downstream ? unseen(start, inputs) : [];
  for (let level = 0; level < depth && (up.length > 0 || down.length > 0); level++) {
    const rows = await EDGES.all(db, {
      outputVersions: arrayLiteral(up.map(item => item.version)), outputs: arrayLiteral(up.map(item => item.field)),
      inputVersions: arrayLiteral(down.map(item => item.version)), inputs: arrayLiteral(down.map(item => item.field)),
    });
    const sources: VersionField[] = [];
    const consumers: VersionField[] = [];
    for (const row of rows) {
      const version = textOrNull(row, 'input_dataset_version_uuid');
      const field = textOrNull(row, 'input_dataset_field_uuid');
      const output = textOrNull(row, 'output_dataset_field_uuid');
      if (field === null || output === null) continue;
      const consumer = { version: text(row, 'output_dataset_version_uuid'), field: output };
      const key = `${consumer.version}:${consumer.field}:${version}:${field}`;
      if (edges.has(key)) continue;
      edges.set(key, row);
      // Older databases can name an input field without recording the version read.
      if (version !== null) sources.push({ version, field });
      if (downstream) consumers.push(consumer);
    }
    up = unseen(sources, outputs);
    down = unseen(consumers, inputs);
  }
  return [...edges.values()];
}

const NODES = sql`
  WITH c AS (
    SELECT * FROM unnest(
      :outputVersions::uuid[], :outputs::uuid[], :inputVersions::uuid[], :inputs::uuid[],
      :descriptions::text[], :types::text[]
    ) AS e (
      output_dataset_version_uuid, output_dataset_field_uuid, input_dataset_version_uuid, input_dataset_field_uuid,
      transformation_description, transformation_type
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
  GROUP BY o.namespace_name, o.dataset_name, o.field_name, o.type, c.output_dataset_version_uuid`;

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
  // A comparison can reach two versions of one column through different branches.
  // Keep short IDs for unambiguous fields and qualify both versions when they meet.
  type Field = Pick<ColumnNodeData, 'namespace' | 'dataset' | 'field' | 'datasetVersion'>;
  const versions = new Map<string, Set<Uuid>>();
  if (!withVersion) {
    for (const node of nodes) {
      for (const field of [node, ...node.inputFields]) {
        if (field.datasetVersion !== null) addTo(versions, datasetFieldNodeId(field), field.datasetVersion);
      }
    }
  }
  const idOf = (field: Field): string => {
    const id = datasetFieldNodeId(field);
    return withVersion || (versions.get(id)?.size ?? 0) > 1 ? datasetFieldNodeId(field, field.datasetVersion) : id;
  };
  const data = new Map<string, ColumnNodeData>();
  const madeFrom = new Map<string, Set<string>>();
  const usedFor = new Map<string, Set<string>>();
  for (const node of nodes) data.set(idOf(node), node);
  for (const node of nodes) {
    const id = idOf(node);
    for (const { transformationDescription: _, transformationType: __, ...input } of node.inputFields) {
      const inputId = idOf(input);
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

/** The column lineage of a dataset, field, job or run. Returns `undefined` when the node has no fields. */
export async function columnLineageOf(db: Queryable, id: NodeId, options: ColumnLineageOptions): Promise<ColumnLineageGraph | undefined> {
  const fields = await findStart(db, id);
  if (fields.length === 0) return undefined;
  const edges = await findEdges(db, fields, options.depth, options.withDownstream);
  return toGraph(await findNodes(db, edges), id.type === 'run' || id.version !== undefined);
}
