import type { Queryable, Row } from '../db/driver.ts';
import { arrayLiteral, sql } from '../db/sql.ts';
import { compareText } from '../util/names.ts';
import { now } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import { randomUuid } from '../util/uuid.ts';
import { text } from './rows.ts';

const FIND = sql`SELECT * FROM sources WHERE name = :name`;
const EXISTS = sql`SELECT EXISTS (SELECT 1 FROM sources WHERE name = :name)`;
const LIST = sql`SELECT * FROM sources ORDER BY name LIMIT :limit OFFSET :offset`;

export function findSource(db: Queryable, name: string): Promise<Row | undefined> {
  return FIND.first(db, { name });
}

export function sourceExists(db: Queryable, name: string): Promise<boolean> {
  return EXISTS.exists(db, { name });
}

export function listSources(db: Queryable, limit: number, offset: number): Promise<readonly Row[]> {
  return LIST.all(db, { limit, offset });
}

const UPSERT = sql`
  INSERT INTO sources (uuid, type, created_at, updated_at, name, connection_url, description)
  VALUES (:uuid, :type, :now, :now, :name, :connectionUrl, :description)
  ON CONFLICT (name) DO UPDATE SET
    type = EXCLUDED.type,
    updated_at = EXCLUDED.updated_at,
    connection_url = EXCLUDED.connection_url,
    description = EXCLUDED.description
  RETURNING *`;

export async function upsertSource(
  db: Queryable,
  source: { name: string; type: string; connectionUrl: string; description: string | null },
): Promise<Row> {
  return (await UPSERT.first(db, { uuid: randomUuid(), now: now(), ...source }))!;
}

export interface UsedSource {
  readonly name: string;
  readonly type: string;
  /** `null` keeps the type and connection URL that a known source has. */
  readonly connectionUrl: string | null;
}

const FIND_BY_NAMES = sql`SELECT uuid, name FROM sources WHERE name = ANY(:names::text[])`;
const INSERT_MISSING = sql`
  INSERT INTO sources (uuid, type, created_at, updated_at, name, connection_url)
  SELECT s.uuid, s.type, :now, :now, s.name, s.url
  FROM unnest(:uuids::uuid[], :types::text[], :names::text[], :urls::text[]) AS s (uuid, type, name, url)
  ON CONFLICT (name) DO NOTHING`;

/** Makes sure that the sources exist and returns their ids by name. */
export async function ensureSources(db: Queryable, sources: ReadonlyMap<string, UsedSource>, at: Instant): Promise<Map<string, string>> {
  const names = [...sources.keys()].sort(compareText);
  const find = async (): Promise<Map<string, string>> => {
    const rows = await FIND_BY_NAMES.all(db, { names: arrayLiteral(names) });
    return new Map(rows.map((row) => [text(row, 'name'), text(row, 'uuid')]));
  };
  const found = await find();
  const missing = names.filter((name) => !found.has(name)).map((name) => sources.get(name)!);
  if (missing.length === 0) return found;
  await INSERT_MISSING.run(db, {
    uuids: arrayLiteral(missing.map(() => randomUuid())),
    types: arrayLiteral(missing.map((source) => source.type)),
    names: arrayLiteral(missing.map((source) => source.name)),
    urls: arrayLiteral(missing.map((source) => source.connectionUrl ?? '')),
    now: at,
  });
  return find();
}

const TOUCH = sql`
  WITH used AS (
    SELECT s.uuid, u.type, u.url
    FROM sources s
    INNER JOIN unnest(:names::text[], :types::text[], :urls::text[]) AS u (name, type, url) ON u.name = s.name
    ORDER BY s.name
    FOR NO KEY UPDATE OF s
  )
  UPDATE sources
  SET updated_at = :now,
      type = CASE WHEN used.url IS NULL THEN sources.type ELSE used.type END,
      connection_url = COALESCE(used.url, sources.connection_url)
  FROM used
  WHERE sources.uuid = used.uuid`;

/**
 * Records that the sources were used. Every event without a source of its own shares the default one, so this
 * belongs at the end of a transaction to keep the lock short.
 */
export async function touchSources(db: Queryable, sources: ReadonlyMap<string, UsedSource>, at: Instant): Promise<void> {
  const used = [...sources.values()];
  await TOUCH.run(db, {
    names: arrayLiteral(used.map((source) => source.name)),
    types: arrayLiteral(used.map((source) => source.type)),
    urls: arrayLiteral(used.map((source) => source.connectionUrl)),
    now: at,
  });
}
