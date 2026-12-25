import type { Queryable } from '../db/driver.ts';
import { sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import type { SearchResult } from '../model.ts';
import { datasetNodeId, jobNodeId } from '../node-id.ts';
import { instant, text } from './rows.ts';

export type SearchSort = 'NAME' | 'UPDATE_AT';

export interface SearchOptions {
  readonly query: string;
  readonly filter?: SearchResult['type'] | undefined;
  readonly sort?: SearchSort | undefined;
  readonly limit: number;
  readonly namespace?: string | undefined;
  /** Only what was updated before this day (`YYYY-MM-DD`). */
  readonly before?: string | undefined;
  /** Only what was updated after the start of this day (`YYYY-MM-DD`). */
  readonly after?: string | undefined;
}

const IN_RANGE = `
  (:namespace::text IS NULL OR x.namespace_name = :namespace)
  AND (:before::date IS NULL OR x.updated_at < :before::date)
  AND (:after::date IS NULL OR x.updated_at > :after::date)`;
const search = (order: string): Statement => sql`
  SELECT * FROM (
    SELECT 'DATASET' AS type, x.name, x.updated_at, x.namespace_name
    FROM datasets_view x
    WHERE (:filter::text IS NULL OR :filter = 'DATASET') AND ${IN_RANGE} AND x.name ILIKE '%' || :query || '%'
    UNION ALL
    SELECT 'JOB', x.name, x.updated_at, x.namespace_name
    FROM jobs_view x
    WHERE (:filter::text IS NULL OR :filter = 'JOB') AND ${IN_RANGE} AND (
      x.name ILIKE '%' || :query || '%'
      OR EXISTS (SELECT 1 FROM unnest(x.aliases) AS a (name) WHERE a.name ILIKE '%' || :query || '%')
    )
  ) r
  ORDER BY ${order}
  LIMIT :limit`;
const SEARCH: Record<SearchSort, Statement> = {
  NAME: search('r.name, r.type, r.namespace_name'),
  UPDATE_AT: search('r.updated_at DESC, r.name, r.type, r.namespace_name'),
};

/** Finds datasets and jobs whose name contains the text, without regard to case. */
export async function searchByName(db: Queryable, options: SearchOptions): Promise<SearchResult[]> {
  const { query, filter = null, sort = 'NAME', limit, namespace = null, before = null, after = null } = options;
  const rows = await SEARCH[sort].all(db, { query, filter, limit, namespace, before, after });
  return rows.map((row) => {
    const type = text(row, 'type') as SearchResult['type'];
    const id = { namespace: text(row, 'namespace_name'), name: text(row, 'name') };
    return {
      type,
      name: id.name,
      updatedAt: instant(row, 'updated_at'),
      namespace: id.namespace,
      nodeId: type === 'DATASET' ? datasetNodeId(id) : jobNodeId(id),
    };
  });
}
