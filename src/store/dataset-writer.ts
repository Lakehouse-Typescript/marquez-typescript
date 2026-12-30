import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import { utf8 } from '../util/hash.ts';
import { stringifyJson } from '../util/json.ts';
import { compareText, datasetSchemaVersionFor, datasetVersionFor } from '../util/names.ts';
import type { Instant } from '../util/time.ts';
import { nameUuidFromBytes, randomUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';
import { toFields } from './dataset-reader.ts';
import { groupBy, text } from './rows.ts';

/** Column lineage: the dataset version and field that an output field is made from. */
export interface InputFieldRef {
  readonly namespace: string | null;
  readonly name: string | null;
  readonly field: string | null;
}

export interface WrittenField {
  readonly name: string;
  readonly type: string | null;
  readonly description: string | null;
}

/** A dataset as it takes part in an event. */
export interface DatasetWrite {
  readonly isInput: boolean;
  /** An opaque dataset version the reader explicitly selected. */
  readonly inputVersion?: string | null;
  /** The namespace of the dataset as it was sent. */
  readonly rawNamespace: string;
  /** The namespace with every character replaced that a stored dataset may not have. */
  readonly namespace: string;
  readonly name: string;
  readonly sourceName: string;
  readonly description: string | null;
  readonly lifecycleState: string;
  readonly fields: readonly WrittenField[] | null;
  /** Other names of the same dataset. */
  readonly aliases: readonly { readonly namespace: string; readonly name: string; readonly type: string | null }[];
}

export interface WrittenDataset<T extends DatasetWrite = DatasetWrite> {
  readonly write: T;
  readonly uuid: Uuid;
  readonly versionUuid: Uuid;
  /** Reading a known version leaves its published schema and metadata intact. */
  readonly reference?: boolean;
  /** The ids of the fields that the event names, by field name. The first one of a name counts. */
  readonly fieldUuids: ReadonlyMap<string, Uuid>;
}

export interface WriteContext {
  /** Record the supplied schema and version while retaining current dataset metadata. */
  readonly historical?: boolean;
  readonly at: Instant;
  readonly runUuid: Uuid | null;
  /** Ids of all namespaces that the datasets and their aliases name, by name. */
  readonly namespaceUuids: ReadonlyMap<string, Uuid>;
  readonly sourceUuids: ReadonlyMap<string, Uuid>;
}

const FIND_SYMLINKS = sql`
  SELECT s.dataset_uuid, s.namespace_uuid, s.name
  FROM dataset_symlinks s
  INNER JOIN unnest(:namespaces::uuid[], :names::text[]) AS w (namespace_uuid, name)
    ON w.namespace_uuid = s.namespace_uuid AND w.name = s.name`;
const INSERT_SYMLINKS = sql`
  INSERT INTO dataset_symlinks (dataset_uuid, name, namespace_uuid, is_primary, type, created_at, updated_at)
  SELECT w.uuid, w.name, w.namespace_uuid, :isPrimary, w.type, :now, :now
  FROM unnest(:uuids::uuid[], :names::text[], :namespaces::uuid[], :types::text[]) AS w (uuid, name, namespace_uuid, type)
  ON CONFLICT (name, namespace_uuid) DO NOTHING`;

interface Symlink {
  readonly uuid: Uuid;
  readonly namespaceUuid: Uuid;
  readonly name: string;
  readonly type: string | null;
}

const symlinkKey = (namespaceUuid: string, name: string): string => `${namespaceUuid} ${name}`;

async function insertSymlinks(db: Queryable, symlinks: readonly Symlink[], isPrimary: boolean, at: Instant): Promise<void> {
  if (symlinks.length === 0) return;
  // One order for all writers, so that two of them that add the same names wait for each other instead of
  // blocking each other.
  const sorted = [...symlinks].sort((a, b) => compareText(a.namespaceUuid, b.namespaceUuid) || compareText(a.name, b.name));
  await INSERT_SYMLINKS.run(db, {
    uuids: arrayLiteral(sorted.map((symlink) => symlink.uuid)),
    names: arrayLiteral(sorted.map((symlink) => symlink.name)),
    namespaces: arrayLiteral(sorted.map((symlink) => symlink.namespaceUuid)),
    types: arrayLiteral(sorted.map((symlink) => symlink.type)),
    isPrimary,
    now: at,
  });
}

/** Finds the ids of datasets by any of their names. A dataset that is new gets an id. */
export async function ensureSymlinks(
  db: Queryable,
  wanted: readonly { readonly namespaceUuid: Uuid; readonly name: string }[],
  at: Instant,
): Promise<Map<string, Uuid>> {
  const unique = [...new Map(wanted.map((item) => [symlinkKey(item.namespaceUuid, item.name), item])).values()];
  const bindings = {
    namespaces: arrayLiteral(unique.map((item) => item.namespaceUuid)),
    names: arrayLiteral(unique.map((item) => item.name)),
  };
  const find = async (): Promise<Map<string, Uuid>> => {
    const rows = await FIND_SYMLINKS.all(db, bindings);
    return new Map(rows.map((row) => [symlinkKey(text(row, 'namespace_uuid'), text(row, 'name')), text(row, 'dataset_uuid')]));
  };
  const found = await find();
  const missing = unique.filter((item) => !found.has(symlinkKey(item.namespaceUuid, item.name)));
  if (missing.length === 0) return found;
  await insertSymlinks(db, missing.map((item) => ({ ...item, uuid: randomUuid(), type: null })), true, at);
  return find();
}

const LOCK_DATASETS = sql`
  SELECT uuid FROM datasets
  WHERE uuid IN (
    SELECT s.dataset_uuid FROM dataset_symlinks s
    INNER JOIN unnest(:namespaces::uuid[], :names::text[]) AS w (namespace_uuid, name)
      ON w.namespace_uuid = s.namespace_uuid AND w.name = s.name
    UNION
    SELECT v.dataset_uuid FROM dataset_versions v WHERE v.run_uuid = :runUuid
  )
  ORDER BY uuid FOR NO KEY UPDATE`;

/**
 * Locks all known datasets that a transaction is about to change: the named ones and those that the run wrote
 * before. Every writer takes these locks in the same order, so writers wait for each other and never block
 * each other.
 */
export async function lockDatasets(db: Queryable, datasets: readonly DatasetWrite[], context: WriteContext): Promise<void> {
  await LOCK_DATASETS.run(db, {
    namespaces: arrayLiteral(datasets.map((dataset) => context.namespaceUuids.get(dataset.rawNamespace)!)),
    names: arrayLiteral(datasets.map((dataset) => dataset.name)),
    runUuid: context.runUuid,
  });
}

// The publication clock belongs to a dataset, even when several jobs write it. Older
// installations recorded the time on the version, its producing run and its facets.
// A version first observed as an input can precede its producer's delivery.
const CAN_PUBLISH = `:eventTime::timestamptz >= COALESCE(
  datasets.last_modified_at AT TIME ZONE 'UTC',
  (SELECT GREATEST(
    CASE WHEN v.run_uuid IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM runs_input_mapping i WHERE i.dataset_version_uuid = v.uuid
    ) THEN v.created_at END, r.ended_at, (
    SELECT MAX(f.lineage_event_time) FROM dataset_facets f
    WHERE f.dataset_version_uuid = v.uuid AND f.run_uuid IS NOT DISTINCT FROM v.run_uuid
  )) FROM dataset_versions v LEFT JOIN runs r ON r.uuid = v.run_uuid
  WHERE v.uuid = datasets.current_version_uuid),
  '-infinity'::timestamptz)`;
const DATASET_COLUMNS = 'uuid, namespace_name, name, physical_name, current_version_uuid';
const HISTORICAL_DATASETS = sql`SELECT ${DATASET_COLUMNS} FROM datasets WHERE uuid = ANY(:uuids::uuid[])`;
const UPSERT_DATASETS = sql`
  INSERT INTO datasets (
    uuid, type, created_at, updated_at, namespace_uuid, namespace_name, source_uuid, source_name, name,
    physical_name, description, is_deleted, is_hidden
  )
  SELECT d.uuid, 'DB_TABLE', :now, :now, d.namespace_uuid, d.namespace_name, d.source_uuid, d.source_name, d.name,
    d.name, d.description, d.is_deleted, false
  FROM unnest(
    :uuids::uuid[], :namespaceUuids::uuid[], :namespaces::text[], :sourceUuids::uuid[], :sources::text[],
    :names::text[], :descriptions::text[], :deleted::boolean[]
  ) AS d (uuid, namespace_uuid, namespace_name, source_uuid, source_name, name, description, is_deleted)
  ORDER BY d.uuid
  ON CONFLICT (uuid) DO UPDATE SET
    type = EXCLUDED.type,
    updated_at = GREATEST(datasets.updated_at, EXCLUDED.updated_at),
    physical_name = EXCLUDED.physical_name,
    description = COALESCE(EXCLUDED.description, datasets.description),
    is_deleted = EXCLUDED.is_deleted,
    is_hidden = EXCLUDED.is_hidden
  WHERE NOT :historical AND (datasets.current_version_uuid IS NULL OR datasets.uuid <> ALL(:pinned::uuid[]))
    AND ${CAN_PUBLISH}
  RETURNING ${DATASET_COLUMNS}`;

const UPSERT_FIELDS = sql`
  INSERT INTO dataset_fields (uuid, type, created_at, updated_at, dataset_uuid, name, description)
  SELECT f.uuid, f.type, :now, :now, f.dataset_uuid, f.name, f.description
  FROM unnest(:uuids::uuid[], :datasets::uuid[], :names::text[], :types::text[], :descriptions::text[])
    AS f (uuid, dataset_uuid, name, type, description)
  ON CONFLICT (dataset_uuid, name, type) DO UPDATE SET
    updated_at = CASE WHEN dataset_fields.dataset_uuid = ANY(:historical::uuid[]) THEN dataset_fields.updated_at ELSE EXCLUDED.updated_at END,
    description = CASE WHEN dataset_fields.dataset_uuid = ANY(:historical::uuid[]) THEN dataset_fields.description
      ELSE COALESCE(EXCLUDED.description, dataset_fields.description) END
  RETURNING uuid, dataset_uuid, name, type`;
// A unique key does not cover rows without a type, so those are looked up first.
const UPDATE_UNTYPED_FIELDS = sql`
  UPDATE dataset_fields SET updated_at = CASE WHEN dataset_uuid = ANY(:historical::uuid[]) THEN updated_at ELSE :now END,
    description = CASE WHEN dataset_uuid = ANY(:historical::uuid[]) THEN description ELSE COALESCE(known.new_description, description) END
  FROM (
    SELECT DISTINCT ON (d.dataset_uuid, d.name) d.uuid, f.description AS new_description
    FROM dataset_fields d
    INNER JOIN unnest(:datasets::uuid[], :names::text[], :descriptions::text[]) AS f (dataset_uuid, name, description)
      ON f.dataset_uuid = d.dataset_uuid AND f.name = d.name
    WHERE d.type IS NULL
    ORDER BY d.dataset_uuid, d.name, d.created_at DESC
  ) known
  WHERE dataset_fields.uuid = known.uuid
  RETURNING dataset_fields.uuid, dataset_fields.dataset_uuid, dataset_fields.name, dataset_fields.type`;

export interface FieldWrite extends WrittenField {
  readonly datasetUuid: Uuid;
}

const fieldKey = (datasetUuid: string, name: string, type: string | null): string => stringifyJson([datasetUuid, name, type]);

/** Creates or updates fields and returns their ids in the order of `fields`. */
export async function upsertFields(db: Queryable, fields: readonly FieldWrite[], at: Instant, protectedDatasets: readonly Uuid[] = []): Promise<Uuid[]> {
  if (fields.length === 0) return [];
  const historical = arrayLiteral(protectedDatasets);
  const keyOf = (field: FieldWrite): string => fieldKey(field.datasetUuid, field.name, field.type);
  const unique = new Map(fields.map((field) => [keyOf(field), field]));
  const uuids = new Map<string, Uuid>();
  const remember = (rows: readonly Row[]): void => {
    for (const row of rows) uuids.set(fieldKey(text(row, 'dataset_uuid'), text(row, 'name'), row['type'] ?? null), text(row, 'uuid'));
  };
  const untyped = [...unique.values()].filter((field) => field.type === null);
  if (untyped.length > 0) {
    remember(
      await UPDATE_UNTYPED_FIELDS.all(db, {
        historical,
        now: at,
        datasets: arrayLiteral(untyped.map((field) => field.datasetUuid)),
        names: arrayLiteral(untyped.map((field) => field.name)),
        descriptions: arrayLiteral(untyped.map((field) => field.description)),
      }),
    );
  }
  const rest = [...unique].filter(([key]) => !uuids.has(key)).map(([, field]) => field);
  if (rest.length > 0) {
    remember(
      await UPSERT_FIELDS.all(db, {
        historical,
        now: at,
        uuids: arrayLiteral(rest.map(() => randomUuid())),
        datasets: arrayLiteral(rest.map((field) => field.datasetUuid)),
        names: arrayLiteral(rest.map((field) => field.name)),
        types: arrayLiteral(rest.map((field) => field.type)),
        descriptions: arrayLiteral(rest.map((field) => field.description)),
      }),
    );
  }
  return fields.map((field) => uuids.get(keyOf(field))!);
}

const INSERT_SCHEMA_VERSIONS = sql`
  INSERT INTO dataset_schema_versions (uuid, dataset_uuid, created_at)
  SELECT s.uuid, s.dataset_uuid, :now FROM unnest(:uuids::uuid[], :datasets::uuid[]) AS s (uuid, dataset_uuid)
  ON CONFLICT DO NOTHING
  RETURNING uuid`;
const INSERT_SCHEMA_FIELDS = sql`
  INSERT INTO dataset_schema_versions_field_mapping (dataset_schema_version_uuid, dataset_field_uuid)
  SELECT m.version, m.field FROM unnest(:versions::uuid[], :fields::uuid[]) AS m (version, field)
  ON CONFLICT DO NOTHING`;

export interface SchemaVersionWrite {
  readonly datasetUuid: Uuid;
  readonly namespace: string;
  readonly name: string;
  readonly fields: readonly WrittenField[];
  readonly fieldUuids: readonly Uuid[];
}

/** Stores the schemas that are new and returns the ids of all of them. */
export async function ensureSchemaVersions(db: Queryable, schemas: readonly SchemaVersionWrite[], at: Instant): Promise<Uuid[]> {
  if (schemas.length === 0) return [];
  const versions = schemas.map((schema) => datasetSchemaVersionFor(schema.namespace, schema.name, schema.fields));
  const inserted = await INSERT_SCHEMA_VERSIONS.all(db, {
    uuids: arrayLiteral(versions),
    datasets: arrayLiteral(schemas.map((schema) => schema.datasetUuid)),
    now: at,
  });
  const isNew = new Set(inserted.map((row) => text(row, 'uuid')));
  const mappings = schemas.flatMap((schema, i) =>
    isNew.has(versions[i]!) ? schema.fieldUuids.map((field) => [versions[i]!, field] as const) : [],
  );
  if (mappings.length > 0) {
    await INSERT_SCHEMA_FIELDS.run(db, {
      versions: arrayLiteral(mappings.map(([version]) => version)),
      fields: arrayLiteral(mappings.map(([, field]) => field)),
    });
  }
  return versions;
}

const UPSERT_VERSIONS = sql`
  INSERT INTO dataset_versions (
    uuid, created_at, dataset_uuid, version, dataset_schema_version_uuid, run_uuid, fields, namespace_name,
    dataset_name, lifecycle_state
  )
  SELECT v.uuid, :now, v.dataset_uuid, v.version, v.schema_uuid, v.run_uuid, v.fields::jsonb, v.namespace, v.name, v.lifecycle
  FROM unnest(
    :uuids::uuid[], :datasets::uuid[], :versions::uuid[], :schemas::uuid[], :runs::uuid[], :fields::text[],
    :namespaces::text[], :names::text[], :lifecycles::text[]
  ) AS v (uuid, dataset_uuid, version, schema_uuid, run_uuid, fields, namespace, name, lifecycle)
  ON CONFLICT (version) DO UPDATE SET run_uuid = COALESCE(EXCLUDED.run_uuid, dataset_versions.run_uuid)
  RETURNING uuid, version`;

export interface VersionWrite {
  readonly datasetUuid: Uuid;
  readonly version: Uuid;
  readonly schemaVersionUuid: Uuid | null;
  readonly runUuid: Uuid | null;
  /** The fields as JSON text. */
  readonly fields: string | null;
  readonly namespace: string;
  readonly name: string;
  readonly lifecycleState: string | null;
}

/** Stores dataset versions and returns their row ids in the order of `versions`. */
export async function upsertVersions(db: Queryable, versions: readonly VersionWrite[], at: Instant): Promise<Uuid[]> {
  if (versions.length === 0) return [];
  const rows = await UPSERT_VERSIONS.all(db, {
    now: at,
    uuids: arrayLiteral(versions.map(() => randomUuid())),
    datasets: arrayLiteral(versions.map((version) => version.datasetUuid)),
    versions: arrayLiteral(versions.map((version) => version.version)),
    schemas: arrayLiteral(versions.map((version) => version.schemaVersionUuid)),
    runs: arrayLiteral(versions.map((version) => version.runUuid)),
    fields: arrayLiteral(versions.map((version) => version.fields)),
    namespaces: arrayLiteral(versions.map((version) => version.namespace)),
    names: arrayLiteral(versions.map((version) => version.name)),
    lifecycles: arrayLiteral(versions.map((version) => version.lifecycleState)),
  });
  const byVersion = new Map(rows.map((row) => [text(row, 'version'), text(row, 'uuid')]));
  return versions.map((version) => byVersion.get(version.version)!);
}

const FIND_VERSION_NAMES = sql`
  SELECT v.uuid, v.dataset_uuid, v.namespace_name, v.dataset_name FROM dataset_versions v WHERE v.uuid = ANY(:uuids::uuid[])`;

/** The datasets of versions, by the name that each dataset had when the version was written. */
export async function findVersionDatasets(
  db: Queryable,
  versionUuids: readonly Uuid[],
): Promise<Map<Uuid, { uuid: Uuid; namespace: string; name: string }>> {
  if (versionUuids.length === 0) return new Map();
  const rows = await FIND_VERSION_NAMES.all(db, { uuids: arrayLiteral(versionUuids) });
  return new Map(
    rows.map((row) => [
      text(row, 'uuid'),
      { uuid: text(row, 'dataset_uuid'), namespace: text(row, 'namespace_name'), name: text(row, 'dataset_name') },
    ]),
  );
}

const INSERT_VERSION_FIELDS = sql`
  INSERT INTO dataset_versions_field_mapping (dataset_version_uuid, dataset_field_uuid)
  SELECT m.version, m.field FROM unnest(:versions::uuid[], :fields::uuid[]) AS m (version, field)
  ON CONFLICT DO NOTHING`;

export async function addVersionFields(db: Queryable, mappings: readonly (readonly [version: Uuid, field: Uuid])[]): Promise<void> {
  if (mappings.length === 0) return;
  await INSERT_VERSION_FIELDS.run(db, {
    versions: arrayLiteral(mappings.map(([version]) => version)),
    fields: arrayLiteral(mappings.map(([, field]) => field)),
  });
}

const SET_CURRENT_VERSIONS = sql`
  UPDATE datasets SET updated_at = :now, current_version_uuid = v.version
  FROM unnest(:datasets::uuid[], :versions::uuid[]) AS v (dataset, version)
  WHERE datasets.uuid = v.dataset`;

export async function setCurrentVersions(
  db: Queryable,
  versions: readonly { readonly datasetUuid: Uuid; readonly versionUuid: Uuid }[],
  at: Instant,
): Promise<void> {
  if (versions.length === 0) return;
  await SET_CURRENT_VERSIONS.run(db, {
    now: at,
    datasets: arrayLiteral(versions.map((version) => version.datasetUuid)),
    versions: arrayLiteral(versions.map((version) => version.versionUuid)),
  });
}

const PUBLISH = `UPDATE datasets SET updated_at = :now, last_modified_at = :eventTime::timestamptz AT TIME ZONE 'UTC', current_version_uuid`;
const PUBLISH_DATASET = sql`${PUBLISH} = :versionUuid WHERE uuid = :datasetUuid AND ${CAN_PUBLISH}`;

export async function publishDataset(db: Queryable, dataset: WrittenDataset, eventTime: Instant, now: Instant): Promise<void> {
  await PUBLISH_DATASET.run(db, { datasetUuid: dataset.uuid, versionUuid: dataset.versionUuid, eventTime, now });
}

const TOUCH_OUTPUTS = sql`
  UPDATE datasets SET updated_at = GREATEST(updated_at, :eventTime), last_modified_at = :eventTime
  WHERE uuid IN (
    SELECT d.uuid FROM datasets d
    WHERE d.uuid IN (SELECT v.dataset_uuid FROM dataset_versions v WHERE v.run_uuid = :runUuid)
    ORDER BY d.uuid FOR NO KEY UPDATE
  ) AND ${CAN_PUBLISH}`;

/** A REST completion records the time of the write and keeps the version selected by PUT. */
export async function touchOutputs(db: Queryable, runUuid: Uuid, eventTime: Instant): Promise<void> {
  await TOUCH_OUTPUTS.run(db, { runUuid, eventTime });
}

const SET_CURRENT_OUTPUTS = sql`
  ${PUBLISH} = v.uuid
  FROM (
    SELECT DISTINCT ON (dv.dataset_uuid) dv.dataset_uuid, dv.uuid
    FROM dataset_versions dv INNER JOIN datasets d ON d.uuid = dv.dataset_uuid
    WHERE dv.run_uuid = :runUuid
    ORDER BY dv.dataset_uuid, dv.uuid = ANY(:latest::uuid[]) DESC, GREATEST(dv.created_at, (
      SELECT MAX(f.lineage_event_time) FROM dataset_facets f
      WHERE f.dataset_version_uuid = dv.uuid AND f.run_uuid = dv.run_uuid
    )) DESC, dv.uuid IS NOT DISTINCT FROM d.current_version_uuid DESC
  ) v
  WHERE datasets.uuid = v.dataset_uuid AND ${CAN_PUBLISH}`;

/**
 * Makes the versions that a run wrote the current ones of their datasets. When a run wrote a dataset more than
 * once, the version in `latest` counts, else the one that it wrote last.
 */
export async function setCurrentOutputs(db: Queryable, runUuid: Uuid, latest: readonly Uuid[], eventTime: Instant, now: Instant): Promise<void> {
  await SET_CURRENT_OUTPUTS.run(db, { runUuid, latest: arrayLiteral(latest), eventTime, now });
}

/** The fields of a version as they are stored with it. */
export function versionFields(
  fields: readonly (WrittenField & { readonly tags?: readonly string[] })[] | null,
): string | null {
  if (fields === null) return null;
  return stringifyJson(
    fields.map(({ name, type, tags, description }) => ({ name, type: type ?? undefined, tags: tags ?? [], description })),
  );
}

/**
 * Splits the datasets of an event into groups in which every dataset occurs once. An event may name the same
 * dataset more than once: twice as an input, as input and output, or by two of its names.
 */
function rounds<T extends DatasetWrite>(datasets: readonly T[], namespaceUuids: ReadonlyMap<string, Uuid>): T[][] {
  const out: T[][] = [];
  let names = new Set<string>();
  for (const dataset of datasets) {
    const key = symlinkKey(namespaceUuids.get(dataset.rawNamespace)!, dataset.name);
    if (out.length === 0 || names.has(key)) {
      out.push([]);
      names = new Set();
    }
    out.at(-1)!.push(dataset);
    names.add(key);
    for (const alias of dataset.aliases) names.add(symlinkKey(namespaceUuids.get(alias.namespace)!, alias.name));
  }
  return out;
}

/**
 * Stores datasets with their fields, schemas and versions, after `lockDatasets`. An input that is known keeps its version; an
 * output gets a new one for each run.
 */
export async function writeDatasets<T extends DatasetWrite>(
  db: Queryable,
  datasets: readonly T[],
  context: WriteContext,
): Promise<WrittenDataset<T>[]> {
  const written: WrittenDataset<T>[] = [];
  for (const round of rounds(datasets, context.namespaceUuids)) {
    const nameOf = (dataset: T) => ({ namespaceUuid: context.namespaceUuids.get(dataset.rawNamespace)!, name: dataset.name });
    const uuids = await ensureSymlinks(db, round.map(nameOf), context.at);
    const entries = round.map((dataset) => {
      const { namespaceUuid, name } = nameOf(dataset);
      return { dataset, uuid: uuids.get(symlinkKey(namespaceUuid, name))! };
    });
    const aliases = entries.flatMap(({ dataset, uuid }) =>
      dataset.aliases.map((alias) => ({
        uuid,
        namespaceUuid: context.namespaceUuids.get(alias.namespace)!,
        name: alias.name,
        type: alias.type,
      })),
    );
    await insertSymlinks(db, aliases, false, context.at);
    let rest = entries;
    while (rest.length > 0) {
      // Two names in the round can lead to one dataset: the second one waits for the next pass.
      const pass = new Map<Uuid, (typeof entries)[number]>();
      const later: typeof entries = [];
      for (const entry of rest) {
        if (pass.has(entry.uuid)) later.push(entry);
        else pass.set(entry.uuid, entry);
      }
      written.push(...(await writeWithReferences(db, [...pass.values()], context)));
      rest = later;
    }
  }
  return written;
}

// Prefer a prior binding on retries, then a producer over a reader-only observation.
// An input facet from an older client may have been attached to the current
// version. For a published version only the producing run can name it.
const INPUT_VERSIONS = sql`
  SELECT DISTINCT ON (v.dataset_uuid) v.dataset_uuid, v.uuid
  FROM unnest(:uuids::uuid[], :pins::text[]) AS p(dataset_uuid, pin)
  JOIN dataset_versions v ON v.dataset_uuid = p.dataset_uuid
  JOIN dataset_facets f ON f.dataset_version_uuid = v.uuid
  WHERE f.name = 'version' AND f.type = 'DATASET'
    AND f.facet -> 'version' ->> 'datasetVersion' = p.pin
    AND (v.run_uuid IS NULL OR f.run_uuid = v.run_uuid)
  ORDER BY v.dataset_uuid, EXISTS (
    SELECT 1 FROM runs_input_mapping m WHERE m.run_uuid = :runUuid AND m.dataset_version_uuid = v.uuid
  ) DESC, (v.run_uuid IS NOT NULL) DESC, f.lineage_event_time DESC, f.created_at DESC, v.uuid`;

type DatasetEntry<T> = { readonly dataset: T; readonly uuid: Uuid };

async function writeWithReferences<T extends DatasetWrite>(
  db: Queryable,
  entries: readonly DatasetEntry<T>[],
  context: WriteContext,
): Promise<WrittenDataset<T>[]> {
  const pinned = entries.filter(({ dataset }) => dataset.inputVersion != null);
  if (pinned.length === 0) return writeDistinct(db, entries, context);
  const known = await INPUT_VERSIONS.all(db, {
    uuids: arrayLiteral(pinned.map(({ uuid }) => uuid)),
    pins: arrayLiteral(pinned.map(({ dataset }) => dataset.inputVersion!)),
    runUuid: context.runUuid,
  });
  const versions = new Map(known.map(row => [text(row, 'dataset_uuid'), text(row, 'uuid')]));
  const pending = entries.filter(({ uuid }) => !versions.has(uuid));
  const created = pending.length ? await writeDistinct(db, pending, context) : [];
  let next = 0;
  return entries.map(({ dataset, uuid }) => {
    const versionUuid = versions.get(uuid);
    return versionUuid == null ? created[next++]! : { write: dataset, uuid, versionUuid, reference: true, fieldUuids: new Map() };
  });
}

// A producer can describe the fields at START, then send a name at COMPLETE.
// For a fresh run or a standalone update, carry forward the current schema.
const KNOWN_SCHEMAS = sql`
  SELECT DISTINCT ON (v.dataset_uuid) v.dataset_uuid, v.fields
  FROM datasets d INNER JOIN dataset_versions v ON v.dataset_uuid = d.uuid
  WHERE d.uuid = ANY(:uuids::uuid[]) AND v.fields IS NOT NULL AND v.created_at <= :at
    AND (v.run_uuid = :runUuid OR d.current_version_uuid = v.uuid)
  ORDER BY v.dataset_uuid, (v.run_uuid = :runUuid) DESC NULLS LAST, v.created_at DESC, v.uuid`;

async function writeDistinct<T extends DatasetWrite>(
  db: Queryable,
  entries: readonly DatasetEntry<T>[],
  context: WriteContext,
): Promise<WrittenDataset<T>[]> {
  const { at, runUuid } = context;
  const datasetRows = await UPSERT_DATASETS.all(db, {
    historical: context.historical ?? false,
    pinned: arrayLiteral(entries.filter(({ dataset }) => dataset.inputVersion != null).map(({ uuid }) => uuid)),
    now: at,
    eventTime: at,
    uuids: arrayLiteral(entries.map(({ uuid }) => uuid)),
    namespaceUuids: arrayLiteral(entries.map(({ dataset }) => context.namespaceUuids.get(dataset.namespace)!)),
    namespaces: arrayLiteral(entries.map(({ dataset }) => dataset.namespace)),
    sourceUuids: arrayLiteral(entries.map(({ dataset }) => context.sourceUuids.get(dataset.sourceName)!)),
    sources: arrayLiteral(entries.map(({ dataset }) => dataset.sourceName)),
    names: arrayLiteral(entries.map(({ dataset }) => dataset.name)),
    descriptions: arrayLiteral(entries.map(({ dataset }) => dataset.description)),
    deleted: arrayLiteral(entries.map(({ dataset }) => (dataset.lifecycleState.toUpperCase() === 'DROP' ? 't' : 'f'))),
  });
  const rows = new Map(datasetRows.map((row) => [text(row, 'uuid'), row]));
  // ON CONFLICT keeps the row locked even when its publication is newer.
  const historical = new Set(entries.filter(({ uuid }) => !rows.has(uuid)).map(({ uuid }) => uuid));
  if (historical.size > 0) {
    const held = await HISTORICAL_DATASETS.all(db, { uuids: arrayLiteral([...historical]) });
    for (const row of held) rows.set(text(row, 'uuid'), row);
  }
  const sparse = entries.filter(({ dataset, uuid }) =>
    !dataset.isInput && dataset.fields === null && !historical.has(uuid) && (runUuid !== null || rows.get(uuid)!['current_version_uuid'] != null),
  );
  if (sparse.length > 0) {
    const known = await KNOWN_SCHEMAS.all(db, { uuids: arrayLiteral(sparse.map(({ uuid }) => uuid)), runUuid, at });
    const schemas = new Map(known.map(row => [text(row, 'dataset_uuid'), toFields(row, 'fields')]));
    entries = entries.map(({ uuid, dataset }) => {
      const fields = schemas.get(uuid);
      return { uuid, dataset: fields ? { ...dataset, fields } : dataset };
    });
  }

  const allFields = entries.flatMap(({ dataset, uuid }) => (dataset.fields ?? []).map((field) => ({ ...field, datasetUuid: uuid })));
  const allFieldUuids = await upsertFields(db, allFields, at, [...historical]);
  const fieldsOf = groupBy(
    allFields.map((field, i) => ({ field, uuid: allFieldUuids[i]! })),
    ({ field }) => field.datasetUuid,
  );

  const versionOf = new Map<Uuid, Uuid>();
  for (const { dataset, uuid } of entries) {
    const current = rows.get(uuid)!['current_version_uuid'];
    if (dataset.isInput && current != null && !historical.has(uuid)) versionOf.set(uuid, current);
  }
  const fresh = entries.filter(({ uuid }) => !versionOf.has(uuid));
  const schemaUuids = await ensureSchemaVersions(
    db,
    fresh.map(({ dataset, uuid }) => ({
      datasetUuid: uuid,
      namespace: text(rows.get(uuid)!, 'namespace_name'),
      name: text(rows.get(uuid)!, 'name'),
      fields: dataset.fields ?? [],
      fieldUuids: (fieldsOf.get(uuid) ?? []).map((field) => field.uuid),
    })),
    at,
  );
  const versionUuids = await upsertVersions(
    db,
    fresh.map(({ dataset, uuid }, i) => ({
      datasetUuid: uuid,
      version: dataset.inputVersion != null
        ? nameUuidFromBytes(utf8(stringifyJson(['openlineage-input', dataset.rawNamespace, dataset.name, dataset.inputVersion])))
        : datasetVersionFor({
            namespace: dataset.rawNamespace,
            sourceName: dataset.sourceName,
            physicalName: text(rows.get(uuid)!, 'physical_name'),
            name: dataset.name,
            lifecycleState: dataset.lifecycleState,
            fields: dataset.fields,
            runId: runUuid,
          }),
      schemaVersionUuid: schemaUuids[i]!,
      runUuid: dataset.isInput ? null : runUuid,
      fields: versionFields(dataset.fields),
      namespace: dataset.rawNamespace,
      name: dataset.name,
      lifecycleState: dataset.lifecycleState,
    })),
    at,
  );
  fresh.forEach(({ uuid }, i) => versionOf.set(uuid, versionUuids[i]!));
  if (runUuid !== null) {
    const inputs = fresh.filter(({ dataset, uuid }) => dataset.isInput && !historical.has(uuid));
    await setCurrentVersions(db, inputs.map(({ uuid }) => ({ datasetUuid: uuid, versionUuid: versionOf.get(uuid)! })), at);
  }

  await addVersionFields(
    db,
    entries.flatMap(({ uuid }) => (fieldsOf.get(uuid) ?? []).map((field) => [versionOf.get(uuid)!, field.uuid] as const)),
  );
  return entries.map(({ dataset, uuid }) => ({
    write: dataset,
    uuid,
    versionUuid: versionOf.get(uuid)!,
    fieldUuids: new Map((fieldsOf.get(uuid) ?? []).reverse().map(({ field, uuid: fieldUuid }) => [field.name, fieldUuid])),
  }));
}

const FIND_RUN_INPUT_FIELDS = sql`
  SELECT d.namespace_name, d.name AS dataset_name, f.name AS field_name, v.uuid AS version_uuid, f.uuid AS field_uuid
  FROM runs_input_mapping r
  INNER JOIN dataset_versions v ON v.uuid = r.dataset_version_uuid
  INNER JOIN datasets_view d ON d.uuid = v.dataset_uuid
  INNER JOIN dataset_versions_field_mapping m ON m.dataset_version_uuid = v.uuid
  INNER JOIN dataset_fields f ON f.uuid = m.dataset_field_uuid
  WHERE r.run_uuid = :runUuid`;
// Under the dataset lock, replace the whole facet, including an explicit empty set.
// An older replay belongs to the event history and leaves the latest links in place.
const REPLACE_COLUMN_LINEAGE = sql`
  WITH selected AS (
    SELECT v.version FROM unnest(:versions::uuid[]) AS v(version)
    WHERE NOT EXISTS (
      SELECT 1 FROM dataset_facets f
      WHERE f.dataset_version_uuid = v.version AND f.run_uuid = :runUuid
        AND f.name = 'columnLineage' AND f.type = 'DATASET' AND f.lineage_event_time > :now
    )
  ), removed AS (
    DELETE FROM column_lineage c USING selected s WHERE c.output_dataset_version_uuid = s.version
  )
  SELECT version FROM selected`;
const INSERT_COLUMN_LINEAGE = sql`
  INSERT INTO column_lineage (
    output_dataset_version_uuid, output_dataset_field_uuid, input_dataset_version_uuid, input_dataset_field_uuid,
    transformation_description, transformation_type, created_at, updated_at
  )
  SELECT l.output_version, l.output_field, l.input_version, l.input_field, l.description, l.type, :now, :now
  FROM unnest(
    :outputVersions::uuid[], :outputFields::uuid[], :inputVersions::uuid[], :inputFields::uuid[],
    :descriptions::text[], :types::text[]
  ) AS l (output_version, output_field, input_version, input_field, description, type)`;

export interface Transformation {
  readonly transformationDescription: string | null;
  readonly transformationType: string | null;
}

export interface ColumnLineageWrite {
  readonly versionUuid: Uuid;
  readonly fieldUuid: Uuid;
  readonly inputs: readonly (InputFieldRef & Transformation)[];
}

/** Links output fields to the fields of the datasets that the run reads. */
export async function writeColumnLineage(
  db: Queryable,
  runUuid: Uuid,
  versions: readonly Uuid[],
  columns: readonly ColumnLineageWrite[],
  at: Instant,
): Promise<void> {
  if (versions.length === 0) return;
  const rows = await REPLACE_COLUMN_LINEAGE.all(db, { versions: arrayLiteral(versions), runUuid, now: at });
  if (columns.length === 0 || rows.length === 0) return;
  const selected = new Set(rows.map(row => text(row, 'version')));
  const keyOf = (namespace: string | null, name: string | null, field: string | null): string => stringifyJson([namespace, name, field]);
  const inputs = groupBy(await FIND_RUN_INPUT_FIELDS.all(db, { runUuid }), (row) =>
    keyOf(text(row, 'namespace_name'), text(row, 'dataset_name'), text(row, 'field_name')),
  );
  const links = new Map<string, readonly [column: ColumnLineageWrite, input: Row, how: Transformation]>();
  for (const column of columns) {
    if (!selected.has(column.versionUuid)) continue;
    for (const input of column.inputs) {
      for (const row of inputs.get(keyOf(input.namespace, input.name, input.field)) ?? []) {
        links.set(`${column.versionUuid}${column.fieldUuid}${row['version_uuid']}${row['field_uuid']}`, [column, row, input]);
      }
    }
  }
  const all = [...links.values()];
  if (all.length === 0) return;
  await INSERT_COLUMN_LINEAGE.run(db, {
    now: at,
    outputVersions: arrayLiteral(all.map(([column]) => column.versionUuid)),
    outputFields: arrayLiteral(all.map(([column]) => column.fieldUuid)),
    inputVersions: arrayLiteral(all.map(([, input]) => text(input, 'version_uuid'))),
    inputFields: arrayLiteral(all.map(([, input]) => text(input, 'field_uuid'))),
    descriptions: arrayLiteral(all.map(([, , how]) => how.transformationDescription)),
    types: arrayLiteral(all.map(([, , how]) => how.transformationType)),
  });
}
