/// <reference types="emscripten" preserve="true" />
import type { PGlite, PGliteOptions, Transaction } from '@electric-sql/pglite';

import type { Database, Queryable, QueryResult, Session, SqlValue } from './driver.ts';
import { toRows } from './driver.ts';

// Results stay in PostgreSQL's text form, whatever the column type is.
const asText = (value: string): string => value;
const parsers = new Proxy({}, { get: () => asText, has: () => true }) as Record<number, (value: string) => string>;
// Parameters are sent as text as well.
const serializers = new Proxy({}, { get: () => (value: unknown) => String(value), has: () => true }) as Record<number, (value: unknown) => string>;

async function run(executor: PGlite | Transaction, text: string, params: readonly SqlValue[]): Promise<QueryResult> {
  const result = await executor.query<(string | null)[]>(text, params as SqlValue[], { rowMode: 'array', parsers, serializers });
  const rows = toRows(
    result.fields.map((field) => field.name),
    result.rows,
  );
  return { rows, rowCount: rows.length || (result.affectedRows ?? 0) };
}

class PgliteSession implements Session {
  private readonly executor: PGlite | Transaction;

  constructor(executor: PGlite | Transaction) {
    this.executor = executor;
  }

  query(text: string, params: readonly SqlValue[] = []): Promise<QueryResult> {
    return run(this.executor, text, params);
  }

  async execute(script: string): Promise<void> {
    await this.executor.exec(script);
  }

  transaction<T>(work: (tx: Session) => Promise<T>): Promise<T> {
    if (!('transaction' in this.executor)) throw new Error('A transaction is already open');
    return this.executor.transaction((tx) => work(new PgliteSession(tx)));
  }
}

/**
 * PostgreSQL embedded in this process with PGlite: in memory, in a folder or in the browser's IndexedDB.
 * It has one connection, so transactions run one after the other.
 */
export class PgliteDatabase implements Database {
  readonly pglite: PGlite;
  private lastSession: Promise<unknown> = Promise.resolve();

  constructor(pglite: PGlite) {
    this.pglite = pglite;
  }

  /**
   * Bootstrap an empty, migrated database once for a test suite. Pass the result
   * as loadDataDir to open independent in-memory databases with the same schema.
   */
  static async createTemplate(): Promise<Blob> {
    const { migrate } = await import('./migrate.ts');
    const database = await PgliteDatabase.open();
    try {
      await migrate(database);
      return await database.pglite.dumpDataDir('none');
    } finally {
      await database.close();
    }
  }

  /** Opens a database. `dataDir` is a folder, `idb://name` in a browser or `memory://`. */
  static async open(dataDir = 'memory://', options: PGliteOptions = {}): Promise<PgliteDatabase> {
    const { PGlite } = await import('@electric-sql/pglite').catch((cause: unknown) => {
      throw new Error("The embedded database is in the package '@electric-sql/pglite'. Install it, or use PostgreSQL.", { cause });
    });
    const pglite = await PGlite.create(dataDir, options);
    await pglite.exec(`SET TIME ZONE 'UTC'; SET DateStyle = 'ISO, MDY'; SET IntervalStyle = 'postgres'`);
    return new PgliteDatabase(pglite);
  }

  query(text: string, params: readonly SqlValue[] = []): Promise<QueryResult> {
    return run(this.pglite, text, params);
  }

  session<T>(work: (session: Session) => Promise<T>): Promise<T> {
    // There is only one connection, so a session waits for the one before it.
    const session = this.lastSession.then(() => work(new PgliteSession(this.pglite)));
    this.lastSession = session.catch(() => undefined);
    return session;
  }

  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    return new PgliteSession(this.pglite).transaction(work);
  }

  close(): Promise<void> {
    return this.pglite.close();
  }
}
