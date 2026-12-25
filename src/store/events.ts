import type { Queryable } from '../db/driver.ts';
import { sql } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import { readStoredRunEvent, storedEvent } from '../openlineage/event.ts';
import type { OpenLineageEvent } from '../openlineage/event.ts';
import { parseJson, stringifyJson } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import type { Instant } from '../util/time.ts';
import type { Uuid } from '../util/uuid.ts';
import { text } from './rows.ts';

const INSERT = sql`
  INSERT INTO lineage_events (event_type, event_time, run_uuid, job_name, job_namespace, event, producer, _event_type)
  VALUES (:eventType, :eventTime, :runUuid, :jobName, :jobNamespace, :event, :producer, :kind)`;

/** Keeps an event as it was received. */
export async function insertEvent(db: Queryable, received: OpenLineageEvent, runUuid: Uuid | null): Promise<void> {
  const { kind, event } = received;
  const job = kind === 'dataset' ? null : received.event.job;
  await INSERT.run(db, {
    eventType: kind === 'run' ? (received.event.eventType ?? '') : null,
    eventTime: event.eventTime,
    runUuid,
    jobName: job?.name ?? null,
    jobNamespace: job?.namespace ?? null,
    event: stringifyJson(storedEvent(event)),
    producer: event.producer,
    kind: `${kind.toUpperCase()}_EVENT`,
  });
}

const list = (direction: 'ASC' | 'DESC'): Statement => sql`
  SELECT event FROM lineage_events
  WHERE event_time < :before AND event_time >= :after AND _event_type = 'RUN_EVENT'
  ORDER BY event_time ${direction}
  LIMIT :limit OFFSET :offset`;
const LIST = { asc: list('ASC'), desc: list('DESC') };
const COUNT = sql`SELECT count(*) FROM lineage_events WHERE event_time < :before AND event_time >= :after`;

export interface EventRange {
  readonly before: Instant;
  readonly after: Instant;
}

/** Lists run events by time. */
export async function listEvents(
  db: Queryable,
  range: EventRange & { sort: 'asc' | 'desc'; limit: number; offset: number },
): Promise<Json[]> {
  const { before, after, limit, offset } = range;
  const rows = await LIST[range.sort].all(db, { before, after, limit, offset });
  return rows.map((row) => readStoredRunEvent(parseJson(text(row, 'event'))));
}

export function countEvents(db: Queryable, range: EventRange): Promise<number> {
  return COUNT.count(db, { before: range.before, after: range.after });
}

const FIND_BY_RUN = sql`SELECT event FROM lineage_events WHERE run_uuid = :runUuid AND _event_type = 'RUN_EVENT'`;

export async function findEventsOfRun(db: Queryable, runUuid: Uuid): Promise<Json[]> {
  return (await FIND_BY_RUN.all(db, { runUuid })).map((row) => parseJson(text(row, 'event')));
}
