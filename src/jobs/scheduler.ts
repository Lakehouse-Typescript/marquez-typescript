import type { Database } from '../db/driver.ts';
import { sql } from '../db/sql.ts';
import type { Logger } from '../server/logger.ts';
import { SILENT } from '../server/logger.ts';
import { applyRetention } from './retention.ts';
import type { RetentionOptions } from './retention.ts';

const MINUTE = 60_000;
const REFRESH = sql`REFRESH MATERIALIZED VIEW lineage_events_by_type_hourly_view`;

/** Brings the hourly statistics of events up to date. */
export async function refreshStatistics(database: Database): Promise<void> {
  await REFRESH.run(database);
}

export interface JobOptions {
  /** Delete old metadata regularly. Without it everything is kept. */
  readonly retention?: (Omit<RetentionOptions, 'dryRun' | 'logger'> & { /** The default is 15. */ readonly everyMinutes?: number | undefined }) | undefined;
  readonly logger?: Logger | undefined;
}

/** Jobs that run until they are stopped. */
export interface RunningJobs extends AsyncDisposable {
  /** Waits for the job that is running and starts no other one. */
  stop(): Promise<void>;
}

/**
 * Starts the regular work of a server: it refreshes the statistics at every full hour and, when asked to,
 * deletes old metadata.
 */
export function startJobs(database: Database, options: JobOptions = {}): RunningJobs {
  const { retention, logger = SILENT } = options;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const running = new Set<Promise<void>>();
  let stopped = false;
  const every = (name: string, delay: () => number, work: () => Promise<unknown>, first = delay()): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      const run = work()
        .then(
          () => undefined,
          (error: unknown) => logger.error(`Failed to ${name}. The next try follows on schedule`, error),
        )
        .finally(() => {
          running.delete(run);
          if (!stopped) every(name, delay, work);
        });
      running.add(run);
    }, first);
    timers.add(timer);
  };
  every('refresh the statistics', () => 60 * MINUTE - (Date.now() % (60 * MINUTE)), () => refreshStatistics(database));
  if (retention) {
    const { everyMinutes = 15, ...policy } = retention;
    every('delete old metadata', () => everyMinutes * MINUTE, () => applyRetention(database, { ...policy, logger }), 0);
  }
  const stop = async (): Promise<void> => {
    stopped = true;
    timers.forEach(clearTimeout);
    await Promise.all(running);
  };
  return { stop, [Symbol.asyncDispose]: stop };
}
