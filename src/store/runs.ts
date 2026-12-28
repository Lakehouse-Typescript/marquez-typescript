import type { Queryable, Row } from '../db/driver.ts';
import { sql } from '../db/sql.ts';
import { stringifyJson } from '../util/json.ts';
import { runArgsChecksum } from '../util/names.ts';
import type { Instant } from '../util/time.ts';
import { randomUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';
import { text } from './rows.ts';

export type RunState = 'NEW' | 'RUNNING' | 'COMPLETED' | 'ABORTED' | 'FAILED';

export const RUN_STATES: readonly RunState[] = ['NEW', 'RUNNING', 'COMPLETED', 'ABORTED', 'FAILED'];

export function isDone(state: RunState): boolean {
  return state === 'COMPLETED' || state === 'ABORTED' || state === 'FAILED';
}

const ENSURE_ARGS = sql`
  WITH inserted AS (
    INSERT INTO run_args (uuid, created_at, args, checksum) VALUES (:uuid, :now, :args, :checksum)
    ON CONFLICT (checksum) DO NOTHING
    RETURNING uuid
  )
  SELECT uuid FROM inserted UNION ALL SELECT uuid FROM run_args WHERE checksum = :checksum LIMIT 1`;

/** Stores the arguments of a run once per distinct set and returns the id of the set. */
export async function ensureRunArgs(db: Queryable, args: Readonly<Record<string, string>>, at: Instant): Promise<Uuid> {
  const bindings = { uuid: randomUuid(), now: at, args: stringifyJson(args), checksum: runArgsChecksum(args) };
  // The second try sees the row of a writer that was faster.
  const row = (await ENSURE_ARGS.first(db, bindings)) ?? (await ENSURE_ARGS.first(db, bindings));
  return text(row!, 'uuid');
}

const COLUMNS = `
  uuid, parent_run_uuid, external_id, created_at, updated_at, job_uuid, run_args_uuid,
  nominal_start_time, nominal_end_time, namespace_name, job_name, location`;
const VALUES = `
  :uuid, :parentRunUuid, :externalId, :now, :now, :jobUuid, :runArgsUuid,
  :nominalStartTime, :nominalEndTime, :namespaceName, :jobName, :location`;
const UPDATES = `
  external_id = EXCLUDED.external_id,
  updated_at = GREATEST(runs.updated_at, EXCLUDED.updated_at),
  nominal_start_time = COALESCE(EXCLUDED.nominal_start_time, runs.nominal_start_time),
  nominal_end_time = COALESCE(EXCLUDED.nominal_end_time, runs.nominal_end_time),
  location = EXCLUDED.location`;

const UPSERT = sql`
  INSERT INTO runs (${COLUMNS}) VALUES (${VALUES})
  ON CONFLICT (uuid) DO UPDATE SET ${UPDATES}`;
// Compare under the row lock. At the same instant a terminal state takes precedence over progress.
const UPSERT_WITH_STATE = sql`
  INSERT INTO runs (${COLUMNS}, current_run_state, transitioned_at) VALUES (${VALUES}, :state, :now)
  ON CONFLICT (uuid) DO UPDATE SET ${UPDATES},
    current_run_state = EXCLUDED.current_run_state,
    transitioned_at = EXCLUDED.transitioned_at
  WHERE runs.transitioned_at IS NULL OR runs.current_run_state = 'NEW'
     OR EXCLUDED.transitioned_at > runs.transitioned_at
     OR (EXCLUDED.transitioned_at = runs.transitioned_at AND
         (EXCLUDED.current_run_state <> 'RUNNING' OR runs.current_run_state NOT IN ('COMPLETED', 'FAILED', 'ABORTED')))`;

export interface RunUpsert {
  readonly uuid: Uuid;
  readonly parentRunUuid: Uuid | null;
  readonly externalId: string | null;
  readonly now: Instant;
  readonly jobUuid: Uuid;
  readonly runArgsUuid: Uuid;
  readonly nominalStartTime: Instant | null;
  readonly nominalEndTime: Instant | null;
  /** `null` leaves the state of a known run as it is. */
  readonly state: RunState | null;
  readonly namespaceName: string;
  readonly jobName: string;
  readonly location: string | null;
}

/** Returns false for an older transition that belongs only in the history. */
export async function upsertRun(db: Queryable, run: RunUpsert): Promise<boolean> {
  return (await (run.state === null ? UPSERT : UPSERT_WITH_STATE).run(db, { ...run })) > 0;
}

const INSERT_STATE = 'INSERT INTO run_states (uuid, transitioned_at, run_uuid, state) VALUES (:uuid, :now, :runUuid, :state)';
const RECORD_STATE = sql`${INSERT_STATE}`;
const RECORD_START = sql`
  WITH recorded AS (${INSERT_STATE} RETURNING uuid, transitioned_at)
  UPDATE runs SET start_run_state_uuid = recorded.uuid, started_at = recorded.transitioned_at
  FROM recorded WHERE runs.uuid = :runUuid AND (
    runs.started_at IS NULL OR recorded.transitioned_at < runs.started_at
    OR (runs.transitioned_at = recorded.transitioned_at AND runs.current_run_state = 'RUNNING')
  )`;
const RECORD_PROGRESS = sql`
  WITH recorded AS (${INSERT_STATE} RETURNING uuid)
  UPDATE runs SET start_run_state_uuid = COALESCE(runs.start_run_state_uuid, recorded.uuid),
    started_at = COALESCE(runs.started_at, :now)
  FROM recorded WHERE runs.uuid = :runUuid`;
const RECORD_END = sql`
  WITH recorded AS (${INSERT_STATE} RETURNING uuid, transitioned_at)
  UPDATE runs SET end_run_state_uuid = recorded.uuid, ended_at = recorded.transitioned_at
  FROM recorded WHERE runs.uuid = :runUuid AND runs.transitioned_at = recorded.transitioned_at`;

/** Adds the start of a run to its history. */
export async function recordStart(db: Queryable, runUuid: Uuid, at: Instant): Promise<void> {
  await RECORD_START.run(db, { uuid: randomUuid(), now: at, runUuid, state: 'RUNNING' });
}

/** Adds a state to the history of a run. A run that is running started now if its start is not known. */
export async function recordRunState(db: Queryable, runUuid: Uuid, state: RunState, at: Instant): Promise<void> {
  const statement = isDone(state) ? RECORD_END : state === 'RUNNING' ? RECORD_PROGRESS : RECORD_STATE;
  await statement.run(db, { uuid: randomUuid(), now: at, runUuid, state });
}

const SET_STATE = sql`
  UPDATE runs SET updated_at = :now, transitioned_at = :now, current_run_state = :state WHERE uuid = :runUuid`;

/** Moves a run to another state. */
export async function setRunState(db: Queryable, runUuid: Uuid, state: RunState, at: Instant): Promise<void> {
  await SET_STATE.run(db, { runUuid, state, now: at });
  if (state === 'RUNNING') await recordStart(db, runUuid, at);
  else await recordRunState(db, runUuid, state, at);
}

const TOUCH_OUTPUTS = sql`
  UPDATE datasets SET updated_at = :now, last_modified_at = :now
  WHERE uuid IN (
    SELECT d.uuid FROM datasets d
    WHERE d.uuid IN (SELECT v.dataset_uuid FROM dataset_versions v WHERE v.run_uuid = :runUuid)
    ORDER BY d.uuid FOR NO KEY UPDATE
  )`;

/** Records that a run has changed the datasets that it writes. */
export async function touchOutputs(db: Queryable, runUuid: Uuid, at: Instant): Promise<void> {
  await TOUCH_OUTPUTS.run(db, { runUuid, now: at });
}

const ADD_INPUTS = sql`
  INSERT INTO runs_input_mapping (run_uuid, dataset_version_uuid)
  SELECT :runUuid, v.uuid FROM unnest(:versions::uuid[]) AS v (uuid)
  ON CONFLICT DO NOTHING`;

export async function addRunInputs(db: Queryable, runUuid: Uuid, versionUuids: readonly Uuid[]): Promise<void> {
  if (versionUuids.length > 0) await ADD_INPUTS.run(db, { runUuid, versions: `{${versionUuids.join(',')}}` });
}

const FIND_JOB_OF_RUN = sql`
  SELECT j.* FROM jobs_view j
  INNER JOIN runs_view r ON r.job_uuid = j.uuid
  WHERE r.uuid = :runUuid`;

/** The job of a run, unless it is hidden or replaced by another job. */
export function findJobOfRun(db: Queryable, runUuid: Uuid): Promise<Row | undefined> {
  return FIND_JOB_OF_RUN.first(db, { runUuid });
}
