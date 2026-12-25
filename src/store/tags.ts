import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import type { Tag } from '../model.ts';
import { compareText } from '../util/names.ts';
import { now } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import { randomUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';
import { text, textOrNull } from './rows.ts';

const UPSERT = sql`
  INSERT INTO tags (uuid, created_at, updated_at, name)
  SELECT t.uuid, :now, :now, t.name FROM unnest(:uuids::uuid[], :names::text[]) AS t (uuid, name)
  ON CONFLICT (name) DO UPDATE SET updated_at = EXCLUDED.updated_at
  RETURNING uuid, name`;

/** Makes sure that the tags exist and returns their ids by name. */
export async function ensureTags(db: Queryable, wanted: Iterable<string>, at: Instant): Promise<Map<string, Uuid>> {
  const names = [...new Set(wanted)].sort(compareText);
  if (names.length === 0) return new Map();
  const rows = await UPSERT.all(db, { now: at, uuids: arrayLiteral(names.map(() => randomUuid())), names: arrayLiteral(names) });
  return new Map(rows.map((row) => [text(row, 'name'), text(row, 'uuid')]));
}

const UPSERT_WITH_DESCRIPTION = sql`
  INSERT INTO tags (uuid, created_at, updated_at, name, description) VALUES (:uuid, :now, :now, :name, :description)
  ON CONFLICT (name) DO UPDATE SET
    updated_at = EXCLUDED.updated_at, description = COALESCE(EXCLUDED.description, tags.description)
  RETURNING *`;

const toTag = (row: Row): Tag => ({ name: text(row, 'name'), description: textOrNull(row, 'description') });

/** Creates or updates a tag. Without a description a known tag keeps the one that it has. */
export async function upsertTag(db: Queryable, tag: Tag): Promise<Tag> {
  return toTag((await UPSERT_WITH_DESCRIPTION.first(db, { uuid: randomUuid(), now: now(), ...tag }))!);
}

const LIST = sql`SELECT * FROM tags ORDER BY name LIMIT :limit OFFSET :offset`;

export async function listTags(db: Queryable, limit: number, offset: number): Promise<Tag[]> {
  return (await LIST.all(db, { limit, offset })).map(toTag);
}

const TAG_DATASET = sql`
  INSERT INTO datasets_tag_mapping (dataset_uuid, tag_uuid, tagged_at)
  SELECT :datasetUuid, t.uuid, :now FROM unnest(:tags::uuid[]) AS t (uuid)
  ON CONFLICT DO NOTHING`;

export async function tagDataset(db: Queryable, datasetUuid: Uuid, names: readonly string[], at: Instant): Promise<void> {
  if (names.length === 0) return;
  const tags = await ensureTags(db, names, at);
  await TAG_DATASET.run(db, { datasetUuid, tags: arrayLiteral([...tags.values()]), now: at });
}

const UNTAG_DATASET = sql`
  DELETE FROM datasets_tag_mapping
  WHERE dataset_uuid = :datasetUuid AND tag_uuid IN (SELECT uuid FROM tags WHERE name = :name)`;

export async function untagDataset(db: Queryable, datasetUuid: Uuid, name: string): Promise<void> {
  await UNTAG_DATASET.run(db, { datasetUuid, name });
}

const TAG_FIELDS = sql`
  INSERT INTO dataset_fields_tag_mapping (dataset_field_uuid, tag_uuid, tagged_at)
  SELECT m.field, m.tag, :now FROM unnest(:fields::uuid[], :tags::uuid[]) AS m (field, tag)
  ON CONFLICT DO NOTHING`;

/** Tags fields, given as pairs of the id of a field and the name of a tag. */
export async function tagFields(db: Queryable, pairs: readonly (readonly [field: Uuid, tag: string])[], at: Instant): Promise<void> {
  if (pairs.length === 0) return;
  const tags = await ensureTags(db, pairs.map(([, tag]) => tag), at);
  await TAG_FIELDS.run(db, {
    now: at,
    fields: arrayLiteral(pairs.map(([field]) => field)),
    tags: arrayLiteral(pairs.map(([, tag]) => tags.get(tag)!)),
  });
}

const FIND_FIELDS = sql`SELECT uuid FROM dataset_fields WHERE dataset_uuid = :datasetUuid AND name = :field`;
// A version has its own copy of the fields with their tags.
const TAG_VERSION_FIELD = sql`
  UPDATE dataset_versions v SET fields = (
    SELECT jsonb_agg(
      CASE WHEN f.field ->> 'name' = :field AND NOT COALESCE(f.field -> 'tags', '[]') @> jsonb_build_array(:tag::text)
        THEN jsonb_set(f.field, '{tags}', COALESCE(f.field -> 'tags', '[]') || jsonb_build_array(:tag::text))
        ELSE f.field
      END ORDER BY f.position
    )
    FROM jsonb_array_elements(v.fields) WITH ORDINALITY AS f (field, position)
  )
  WHERE v.uuid = (SELECT current_version_uuid FROM datasets WHERE uuid = :datasetUuid)
  AND v.fields @> jsonb_build_array(jsonb_build_object('name', :field::text))`;

export async function tagField(db: Queryable, datasetUuid: Uuid, field: string, tag: string, at: Instant): Promise<void> {
  const fields = await FIND_FIELDS.all(db, { datasetUuid, field });
  await tagFields(db, fields.map((row) => [text(row, 'uuid'), tag]), at);
  await TAG_VERSION_FIELD.run(db, { datasetUuid, field, tag });
}

const UNTAG_FIELD = sql`
  DELETE FROM dataset_fields_tag_mapping
  WHERE tag_uuid IN (SELECT uuid FROM tags WHERE name = :tag)
  AND dataset_field_uuid IN (SELECT uuid FROM dataset_fields WHERE dataset_uuid = :datasetUuid AND name = :field)`;
const UNTAG_VERSION_FIELDS = sql`
  UPDATE dataset_versions v SET fields = (
    SELECT jsonb_agg(
      CASE WHEN f.field ->> 'name' = :field AND f.field ? 'tags'
        THEN jsonb_set(f.field, '{tags}', (f.field -> 'tags') - :tag::text)
        ELSE f.field
      END ORDER BY f.position
    )
    FROM jsonb_array_elements(v.fields) WITH ORDINALITY AS f (field, position)
  )
  WHERE v.dataset_uuid = :datasetUuid
  AND v.fields @> jsonb_build_array(jsonb_build_object('name', :field::text, 'tags', jsonb_build_array(:tag::text)))`;

/** Takes a tag off a field, also in all versions of the dataset. */
export async function untagField(db: Queryable, datasetUuid: Uuid, field: string, tag: string): Promise<void> {
  await UNTAG_FIELD.run(db, { datasetUuid, field, tag });
  await UNTAG_VERSION_FIELDS.run(db, { datasetUuid, field, tag });
}

const TAG_JOB = sql`
  INSERT INTO jobs_tag_mapping (job_uuid, tag_uuid, tagged_at)
  SELECT :jobUuid, t.uuid, :now FROM unnest(:tags::uuid[]) AS t (uuid)
  ON CONFLICT DO NOTHING`;
const FIND_BY_NAMES = sql`SELECT uuid, name FROM tags WHERE name = ANY (:names::text[])`;

/** Tags a job. Tags that exist already are not changed. */
export async function tagJob(db: Queryable, jobUuid: Uuid, names: readonly string[], at: Instant): Promise<void> {
  if (names.length === 0) return;
  const known = new Map((await FIND_BY_NAMES.all(db, { names: arrayLiteral(names) })).map((row) => [text(row, 'name'), text(row, 'uuid')]));
  const added = await ensureTags(db, names.filter((name) => !known.has(name)), at);
  await TAG_JOB.run(db, { jobUuid, tags: arrayLiteral([...known.values(), ...added.values()]), now: at });
}

const UNTAG_JOB = sql`
  DELETE FROM jobs_tag_mapping WHERE job_uuid = :jobUuid AND tag_uuid IN (SELECT uuid FROM tags WHERE name = :name)`;

export async function untagJob(db: Queryable, jobUuid: Uuid, name: string): Promise<void> {
  await UNTAG_JOB.run(db, { jobUuid, name });
}
