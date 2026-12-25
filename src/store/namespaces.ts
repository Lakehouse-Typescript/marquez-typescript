import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import { ANONYMOUS_OWNER, compareText } from '../util/names.ts';
import { now } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import { randomUuid } from '../util/uuid.ts';
import { isTrue, text } from './rows.ts';

const FIND_BY_NAMES = sql`SELECT * FROM namespaces WHERE name = ANY(:names::text[])`;
const INSERT_MISSING = sql`
  INSERT INTO namespaces (uuid, created_at, updated_at, name, current_owner_name)
  SELECT n.uuid, :now, :now, n.name, :owner FROM unnest(:uuids::uuid[], :names::text[]) AS n (uuid, name)
  ON CONFLICT (name) DO NOTHING`;
const SHOW = sql`UPDATE namespaces SET is_hidden = false WHERE name = ANY(:names::text[]) AND is_hidden`;

/**
 * Makes sure that the namespaces exist and are visible, and returns their rows by name. Existing namespaces
 * are not written to, because many writers share them.
 */
export async function ensureNamespaces(db: Queryable, wanted: Iterable<string>, at: Instant): Promise<Map<string, Row>> {
  const names = [...new Set(wanted)].sort(compareText);
  const find = async (): Promise<Map<string, Row>> => {
    const rows = await FIND_BY_NAMES.all(db, { names: arrayLiteral(names) });
    return new Map(rows.map((row) => [text(row, 'name'), row]));
  };
  let found = await find();
  const missing = names.filter((name) => !found.has(name));
  if (missing.length > 0) {
    await INSERT_MISSING.run(db, {
      uuids: arrayLiteral(missing.map(() => randomUuid())),
      names: arrayLiteral(missing),
      now: at,
      owner: ANONYMOUS_OWNER,
    });
    found = await find();
  }
  const hidden = [...found.values()].filter((row) => isTrue(row, 'is_hidden')).map((row) => text(row, 'name'));
  if (hidden.length > 0) await SHOW.run(db, { names: arrayLiteral(hidden) });
  return found;
}

export async function ensureNamespace(db: Queryable, name: string, at: Instant): Promise<Row> {
  return (await ensureNamespaces(db, [name], at)).get(name)!;
}

const FIND = sql`SELECT * FROM namespaces WHERE name = :name`;

export function findNamespace(db: Queryable, name: string): Promise<Row | undefined> {
  return FIND.first(db, { name });
}

const EXISTS = sql`SELECT EXISTS (SELECT 1 FROM namespaces WHERE name = :name)`;

export function namespaceExists(db: Queryable, name: string): Promise<boolean> {
  return EXISTS.exists(db, { name });
}

const LIST = sql`SELECT * FROM namespaces ORDER BY name LIMIT :limit OFFSET :offset`;
const LIST_WITH_EXCLUSION = sql`SELECT * FROM namespaces WHERE name !~ :excluded ORDER BY name LIMIT :limit OFFSET :offset`;

/** Lists namespaces by name, without those that match the regular expression `excluded`. */
export function listNamespaces(db: Queryable, page: { limit: number; offset: number; excluded?: string | undefined }): Promise<readonly Row[]> {
  const { limit, offset, excluded } = page;
  return excluded === undefined ? LIST.all(db, { limit, offset }) : LIST_WITH_EXCLUSION.all(db, { limit, offset, excluded });
}

const UPSERT_WITH_DESCRIPTION = sql`
  INSERT INTO namespaces (uuid, created_at, updated_at, name, current_owner_name, description, is_hidden)
  VALUES (:uuid, :now, :now, :name, :owner, :description, false)
  ON CONFLICT (name) DO UPDATE SET updated_at = EXCLUDED.updated_at, is_hidden = false, description = EXCLUDED.description
  RETURNING *`;
const UPSERT_OWNER = sql`
  INSERT INTO owners (uuid, created_at, name) VALUES (:uuid, :now, :name)
  ON CONFLICT (name) DO UPDATE SET created_at = EXCLUDED.created_at
  RETURNING *`;
const END_OWNERSHIP = sql`
  UPDATE namespace_ownerships SET ended_at = :now
  WHERE namespace_uuid = :namespaceUuid AND owner_uuid = (SELECT uuid FROM owners WHERE name = :owner)`;
const START_OWNERSHIP = sql`
  INSERT INTO namespace_ownerships (uuid, started_at, namespace_uuid, owner_uuid)
  VALUES (:uuid, :now, :namespaceUuid, :ownerUuid)
  ON CONFLICT (namespace_uuid, owner_uuid) DO UPDATE SET started_at = EXCLUDED.started_at, ended_at = NULL`;
const SET_OWNER = sql`UPDATE namespaces SET updated_at = :now, current_owner_name = :owner WHERE uuid = :uuid`;

export async function upsertNamespace(db: Queryable, name: string, owner: string, description: string | null): Promise<Row> {
  const at = now();
  let row: Row;
  if (description !== null) {
    row = (await UPSERT_WITH_DESCRIPTION.first(db, { uuid: randomUuid(), now: at, name, owner, description }))!;
  } else {
    const existing = await findNamespace(db, name);
    if (!existing) {
      await INSERT_MISSING.run(db, { uuids: arrayLiteral([randomUuid()]), names: arrayLiteral([name]), now: at, owner });
    } else if (isTrue(existing, 'is_hidden')) {
      await SHOW.run(db, { names: arrayLiteral([name]) });
    }
    row = (await findNamespace(db, name))!;
  }
  const current = row['current_owner_name'];
  if (current != null && current.toLowerCase() !== owner.toLowerCase()) {
    const uuid = text(row, 'uuid');
    const ownerRow = (await UPSERT_OWNER.first(db, { uuid: randomUuid(), now: at, name: owner }))!;
    await END_OWNERSHIP.run(db, { now: at, namespaceUuid: uuid, owner: current });
    await START_OWNERSHIP.run(db, { uuid: randomUuid(), now: at, namespaceUuid: uuid, ownerUuid: text(ownerRow, 'uuid') });
    await SET_OWNER.run(db, { now: at, owner: text(ownerRow, 'name'), uuid });
  }
  return (await findNamespace(db, name))!;
}
