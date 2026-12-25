import type { Queryable, Row } from '../db/driver.ts';
import { sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import type { IntervalMetric, LineageMetric } from '../model.ts';
import { instant, text } from './rows.ts';

export type StatsPeriod = 'DAY' | 'WEEK';

const COUNTS = ['fail', 'start', 'complete', 'abort'] as const;
const countEvents = COUNTS.map((type) => `count(*) FILTER (WHERE event_type = '${type.toUpperCase()}') AS ${type}`).join(', ');
const counts = COUNTS.map((type) => `COALESCE(live.${type}, stored.${type}, 0) AS ${type}`).join(', ');

// The view holds past hours. The events of the current hour and day are counted when they are asked for.
const EVENTS_OF_DAY = sql`
  WITH series AS (
    SELECT generate_series(date_trunc('hour', now() - INTERVAL '23 hours'), date_trunc('hour', now()), INTERVAL '1 hour') AS start_interval
  ),
  live AS (
    SELECT date_trunc('hour', now()) AS start_interval, ${countEvents}
    FROM lineage_events
    WHERE event_time >= date_trunc('hour', now()) AND event_time < date_trunc('hour', now()) + INTERVAL '1 hour'
  )
  SELECT s.start_interval, s.start_interval + INTERVAL '1 hour' AS end_interval, ${counts}
  FROM series s
  LEFT JOIN lineage_events_by_type_hourly_view stored ON stored.start_interval = s.start_interval
  LEFT JOIN live ON live.start_interval = s.start_interval
  ORDER BY s.start_interval`;
const LOCAL_DAYS = `
  today AS (SELECT date_trunc('day', now() AT TIME ZONE :timezone) AS day),
  series AS (SELECT generate_series(day - INTERVAL '6 days', day, INTERVAL '1 day') AS start_interval FROM today)`;
const EVENTS_OF_WEEK = sql`
  WITH ${LOCAL_DAYS},
  stored AS (
    SELECT date_trunc('day', v.start_interval AT TIME ZONE :timezone) AS start_interval,
      ${COUNTS.map((type) => `sum(v.${type}) AS ${type}`).join(', ')}
    FROM lineage_events_by_type_hourly_view v, today
    WHERE v.start_interval >= (today.day - INTERVAL '6 days') AT TIME ZONE :timezone
    GROUP BY 1
  ),
  live AS (
    SELECT today.day AS start_interval, ${countEvents}
    FROM lineage_events e, today
    WHERE e.event_time >= today.day AT TIME ZONE :timezone AND e.event_time < (today.day + INTERVAL '1 day') AT TIME ZONE :timezone
    GROUP BY today.day
  )
  SELECT s.start_interval, s.start_interval + INTERVAL '1 day' AS end_interval, ${counts}
  FROM series s
  LEFT JOIN stored ON stored.start_interval = s.start_interval
  LEFT JOIN live ON live.start_interval = s.start_interval
  ORDER BY s.start_interval`;

/** The number of events by type for every hour of the last day or every day of the last week. */
export async function countEventsByType(db: Queryable, period: StatsPeriod, timezone: string): Promise<LineageMetric[]> {
  const rows = period === 'DAY' ? await EVENTS_OF_DAY.all(db) : await EVENTS_OF_WEEK.all(db, { timezone });
  return rows.map((row) => ({
    ...toInterval(row),
    fail: Number(text(row, 'fail')),
    start: Number(text(row, 'start')),
    complete: Number(text(row, 'complete')),
    abort: Number(text(row, 'abort')),
  }));
}

const toInterval = (row: Row) => ({ startInterval: instant(row, 'start_interval'), endInterval: instant(row, 'end_interval') });

export type CountedTable = 'jobs' | 'datasets' | 'sources';

const growth = (series: string, startOf: string, step: string, table: CountedTable): Statement => sql`
  WITH ${series},
  created AS (
    SELECT GREATEST(${startOf}, (SELECT min(start_interval) FROM series)) AS start_interval, count(*) AS count
    FROM ${table} GROUP BY 1
  )
  SELECT s.start_interval, s.start_interval + INTERVAL '${step}' AS end_interval,
    COALESCE(sum(c.count) OVER (ORDER BY s.start_interval), 0) AS count
  FROM series s LEFT JOIN created c ON c.start_interval = s.start_interval
  ORDER BY s.start_interval`;
const ofDay = (table: CountedTable): Statement =>
  growth(
    `series AS (SELECT generate_series(date_trunc('hour', now() - INTERVAL '23 hours'), date_trunc('hour', now()), INTERVAL '1 hour') AS start_interval)`,
    `date_trunc('hour', created_at)`,
    '1 hour',
    table,
  );
const ofWeek = (table: CountedTable): Statement =>
  growth(LOCAL_DAYS, `date_trunc('day', created_at AT TIME ZONE :timezone)`, '1 day', table);
const GROWTH: Record<CountedTable, Record<StatsPeriod, Statement>> = {
  jobs: { DAY: ofDay('jobs'), WEEK: ofWeek('jobs') },
  datasets: { DAY: ofDay('datasets'), WEEK: ofWeek('datasets') },
  sources: { DAY: ofDay('sources'), WEEK: ofWeek('sources') },
};

/** The number of jobs, datasets or sources at the end of every hour of the last day or every day of the last week. */
export async function countOverTime(db: Queryable, table: CountedTable, period: StatsPeriod, timezone: string): Promise<IntervalMetric[]> {
  const rows = await GROWTH[table][period].all(db, { timezone });
  return rows.map((row) => ({ ...toInterval(row), count: Number(text(row, 'count')) }));
}
