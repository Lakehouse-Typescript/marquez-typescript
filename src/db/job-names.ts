import type { Session } from './driver.ts';
import { sqlState } from './driver.ts';
import { sql } from './sql.ts';

const NAMED = `
  WITH RECURSIVE named AS (
    SELECT uuid, name::text AS full_name, NULL::text AS parent_name, 1 AS depth FROM jobs WHERE parent_job_uuid IS NULL
    UNION ALL
    SELECT j.uuid, p.full_name || '.' || j.name, p.full_name, p.depth + 1 FROM jobs j JOIN named p ON p.uuid = j.parent_job_uuid
  )`;

// A job keeps the name for others when it is the newest one that is no alias, those with a parent first. The others
// become its aliases and get a number after their name. Parents come before their children, whose names change with them.
const RENAME_TOPMOST = sql`
  ${NAMED},
  ranked AS (
    SELECT j.uuid, j.name, j.namespace_uuid, n.depth,
      first_value(j.uuid) OVER same_name AS kept,
      row_number() OVER same_name - 1 AS place
    FROM jobs j JOIN named n ON n.uuid = j.uuid
    WINDOW same_name AS (
      PARTITION BY j.namespace_uuid, n.full_name
      ORDER BY j.symlink_target_uuid IS NOT NULL, j.parent_job_uuid IS NULL, j.updated_at DESC, j.uuid
    )
  ),
  renamed AS (
    SELECT r.uuid, r.kept, r.name || '_' || r.place + (
      SELECT COALESCE(max(right(o.name, -length(r.name) - 1)::bigint), 0) FROM jobs o
      WHERE o.namespace_uuid = r.namespace_uuid AND starts_with(o.name, r.name || '_') AND right(o.name, -length(r.name) - 1) ~ '^\\d{1,9}$'
    ) AS name
    FROM ranked r
    WHERE r.place > 0 AND r.depth = (SELECT min(depth) FROM ranked WHERE place > 0)
  )
  UPDATE jobs SET name = r.name, symlink_target_uuid = COALESCE(jobs.symlink_target_uuid, r.kept)
  FROM renamed r WHERE r.uuid = jobs.uuid`;

// The step reads the full names here.
const REFRESH_FULL_NAMES = sql`
  ${NAMED}
  UPDATE jobs_fqn SET job_fqn = n.full_name, parent_job_name = n.parent_name
  FROM named n WHERE n.uuid = jobs_fqn.uuid AND n.full_name <> jobs_fqn.job_fqn`;

/**
 * Runs the step that writes the full name of each job and makes it unique. In databases of old versions two jobs can
 * have the same full name, like `c` of the parent `a.b` and `b.c` of the parent `a`, where the step needs some help.
 */
export async function runWithUniqueJobNames(session: Session, script: string): Promise<void> {
  await session.execute('SAVEPOINT job_names');
  try {
    await session.execute(script);
  } catch (error) {
    if (sqlState(error) !== '23505') throw error;
    await session.execute('ROLLBACK TO SAVEPOINT job_names');
    while ((await RENAME_TOPMOST.run(session)) > 0);
    await REFRESH_FULL_NAMES.run(session);
    await session.execute(script);
  }
}
