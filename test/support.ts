import { PgliteDatabase } from '../src/db/pglite.ts';
import { Marquez, MarquezClient } from '../src/index.ts';
import type { Database, LineageEvent, MarquezOptions } from '../src/index.ts';

const PRODUCER = 'https://example.com/producer';

/** A server with an empty database in memory, and a client that talks to it without a network. */
export async function start(options: Omit<MarquezOptions, 'database'> = {}) {
  const database = await PgliteDatabase.open();
  const marquez = await Marquez.create({ database, ...options });
  const client = new MarquezClient({ url: 'http://marquez.test', fetch: marquez.fetch });
  return { database, marquez, client };
}

/** Empties every table, which is faster than a new database. */
export async function clear(database: Database): Promise<void> {
  const { rows } = await database.query("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'flyway_schema_history'");
  await database.query(`TRUNCATE ${rows.map(({ name }) => name).join(', ')}`);
}

export const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const facet = <T extends object>(content: T) => ({ _producer: PRODUCER, _schemaURL: 'https://example.com/facet.json', ...content });

export const schemaOf = (...names: string[]) => facet({ fields: names.map((name) => ({ name, type: 'VARCHAR' })) });

export interface RunOptions {
  readonly run?: number;
  readonly type?: 'START' | 'RUNNING' | 'COMPLETE' | 'ABORT' | 'FAIL' | 'OTHER';
  readonly at?: string;
  readonly job?: string;
  readonly jobFacets?: object;
  readonly runFacets?: object;
  readonly inputs?: Readonly<Record<string, object>>;
  readonly outputs?: Readonly<Record<string, object>>;
}

/** An event of a job in the namespace `etl`. The datasets are in `db`, by name with their facets. */
export function runEvent({ run = 1, type = 'COMPLETE', at = '2026-01-01T12:00:00Z', job = 'load', ...rest }: RunOptions = {}): LineageEvent {
  const datasets = (byName: Readonly<Record<string, object>> = {}) =>
    Object.entries(byName).map(([name, facets]) => ({ namespace: 'db', name, facets }));
  return {
    eventType: type,
    eventTime: at,
    producer: PRODUCER,
    schemaURL: 'https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/RunEvent',
    run: { runId: uuid(run), facets: rest.runFacets ?? {} },
    job: { namespace: 'etl', name: job, facets: rest.jobFacets ?? {} },
    inputs: datasets(rest.inputs),
    outputs: datasets(rest.outputs),
  };
}
