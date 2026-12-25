import { PostgresProtocolClient } from 'postgres-protocol';
import type { ClientQueryResult, PostgresPreparedStatement, PostgresProtocolClientOptions } from 'postgres-protocol';

import type { Database, Queryable, QueryResult, Session, SqlValue } from './driver.ts';
import { sqlState, toRows } from './driver.ts';
import { readPostgresUrl } from './postgres-url.ts';

export interface PostgresOptions {
  /** `postgres://user:password@host:5432/name?sslmode=verify-full`. The other options overrule what it says. */
  readonly url?: string;
  /** The default is `localhost`. */
  readonly host?: string;
  /** The default is 5432. */
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  /** The default is the name of the user. */
  readonly database?: string;
  /** `true` or the TLS options of Node.js. The default is `false`. */
  readonly ssl?: PostgresProtocolClientOptions['ssl'];
  /** What `pg_stat_activity` shows. The default is `marquez`. */
  readonly applicationName?: string;
  /** The schema that holds the tables. The default is the `search_path` of the server. */
  readonly schema?: string;
  /** The most connections that are open at the same time. The default is 20. */
  readonly max?: number;
  /** How long an unused connection stays open in milliseconds. The default is 60,000. */
  readonly idleTimeoutMs?: number;
  /** How long a query waits for a free connection in milliseconds. The default is 30,000. */
  readonly acquireTimeoutMs?: number;
  /** How long it can take to connect in milliseconds. The default is 10,000. */
  readonly connectionTimeoutMs?: number;
  /** Reuse server-side prepared statements. Turn it off behind a pooler in transaction mode. The default is `true`. */
  readonly preparedStatements?: boolean;
  /** Called for the notices of the server. */
  readonly onNotice?: PostgresProtocolClientOptions['onNotice'];
}

/** A statement is prepared on the server when a connection runs it for the third time. */
const PREPARE_AFTER = 2;
const MAX_STATEMENTS = 500;

interface CachedStatement {
  uses: number;
  prepared?: Promise<PostgresPreparedStatement>;
}

function lastResult(results: readonly ClientQueryResult[]): QueryResult {
  const result = results.at(-1);
  if (!result) return { rows: [], rowCount: 0 };
  const rows = toRows(
    result.columns.map((column) => column.name),
    result.rows as readonly (readonly (string | null)[])[],
  );
  return { rows, rowCount: result.rowCount ?? rows.length };
}

class PostgresConnection implements Session {
  readonly client: PostgresProtocolClient;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly statements = new Map<string, CachedStatement>();
  private readonly reuseStatements: boolean;

  constructor(client: PostgresProtocolClient, reuseStatements: boolean) {
    this.client = client;
    this.reuseStatements = reuseStatements;
  }

  async query(text: string, params: readonly SqlValue[] = []): Promise<QueryResult> {
    if (!this.reuseStatements) return lastResult(await this.client.query(text, params));
    let statement = this.statements.get(text);
    if (statement) {
      this.statements.delete(text);
    } else {
      statement = { uses: 0 };
      if (this.statements.size >= MAX_STATEMENTS) this.forgetOldest();
    }
    this.statements.set(text, statement);
    if (statement.uses++ < PREPARE_AFTER) return lastResult(await this.client.query(text, params));
    try {
      statement.prepared ??= this.client.prepare(text);
      const prepared = await statement.prepared;
      return lastResult(await prepared.execute(params));
    } catch (error) {
      this.statements.delete(text);
      const state = sqlState(error);
      // The table changed since the statement was prepared, or a pooler dropped it: plan it again.
      if ((state === '0A000' || state === '26000') && this.client.readyStatus === 'I') {
        return lastResult(await this.client.query(text, params));
      }
      throw error;
    }
  }

  async execute(script: string): Promise<void> {
    await this.client.query(script);
  }

  async transaction<T>(work: (tx: Session) => Promise<T>): Promise<T> {
    await this.execute('BEGIN');
    let result: T;
    try {
      result = await work(this);
    } catch (error) {
      if (this.client.isConnected) await this.execute('ROLLBACK').catch(() => this.client.destroy());
      throw error;
    }
    await this.execute('COMMIT');
    return result;
  }

  private forgetOldest(): void {
    const [text, statement] = this.statements.entries().next().value!;
    this.statements.delete(text);
    void statement.prepared?.then((prepared) => prepared.close()).catch(() => undefined);
  }
}

interface Waiter {
  readonly resolve: (connection: PostgresConnection) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * A PostgreSQL database behind a connection pool.
 *
 * ```ts
 * const database = new PostgresDatabase({ url: 'postgres://marquez:secret@localhost:5432/marquez' });
 * ```
 */
export class PostgresDatabase implements Database {
  private readonly options: PostgresOptions & { readonly user: string };
  private readonly max: number;
  private readonly idle: PostgresConnection[] = [];
  private readonly waiting: Waiter[] = [];
  private open = 0;
  private closed = false;
  private onDrained: (() => void) | undefined;

  constructor(options: PostgresOptions) {
    const known = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as PostgresOptions;
    const all = options.url === undefined ? known : { ...readPostgresUrl(options.url), ...known };
    if (all.user === undefined) throw new TypeError("The option 'user' is missing");
    this.options = { ...all, user: all.user };
    this.max = Math.max(1, all.max ?? 20);
  }

  /** How many connections there are, and how many queries wait for one. */
  get stats(): { readonly open: number; readonly idle: number; readonly waiting: number } {
    return { open: this.open, idle: this.idle.length, waiting: this.waiting.length };
  }

  query(text: string, params?: readonly SqlValue[]): Promise<QueryResult> {
    return this.session((session) => session.query(text, params));
  }

  async session<T>(work: (session: Session) => Promise<T>): Promise<T> {
    const connection = await this.acquire();
    try {
      return await work(connection);
    } finally {
      this.release(connection);
    }
  }

  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.session((session) => session.transaction(work));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiting.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('The database is closed'));
    }
    await Promise.all(this.idle.splice(0).map((connection) => this.dispose(connection)));
    if (this.open > 0) await new Promise<void>((resolve) => (this.onDrained = resolve));
  }

  private async connect(): Promise<PostgresConnection> {
    const { options } = this;
    const client = await PostgresProtocolClient.connect({
      host: options.host ?? 'localhost',
      port: options.port ?? 5432,
      user: options.user,
      ...(options.password === undefined ? {} : { password: options.password }),
      database: options.database ?? options.user,
      ...(options.ssl === undefined ? {} : { ssl: options.ssl }),
      applicationName: options.applicationName ?? 'marquez',
      connectionTimeoutMs: options.connectionTimeoutMs ?? 10_000,
      onNotice: options.onNotice ?? (() => undefined),
      startupParameters: {
        TimeZone: 'UTC',
        DateStyle: 'ISO, MDY',
        ...(options.schema === undefined ? {} : { search_path: options.schema }),
      },
    });
    const isDirect = options.preparedStatements ?? true;
    if (isDirect) {
      // The queries are short. Compiling one takes longer than running it. A pooler does not take this at the start.
      try {
        await client.query('SET jit = off');
      } catch (error) {
        client.destroy();
        throw error;
      }
    }
    return new PostgresConnection(client, isDirect);
  }

  private async acquire(): Promise<PostgresConnection> {
    if (this.closed) throw new Error('The database is closed');
    for (let connection = this.idle.pop(); connection; connection = this.idle.pop()) {
      clearTimeout(connection.idleTimer);
      if (connection.client.isConnected) return connection;
      this.open--;
    }
    if (this.open < this.max) {
      this.open++;
      try {
        return await this.connect();
      } catch (error) {
        this.forget();
        this.replaceForWaiter();
        throw error;
      }
    }
    return new Promise((resolve, reject) => {
      const timeout = this.options.acquireTimeoutMs ?? 30_000;
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(waiter), 1);
        reject(new Error(`No database connection became free within ${timeout} ms`));
      }, timeout);
      const waiter: Waiter = { resolve, reject, timer };
      this.waiting.push(waiter);
    });
  }

  private release(connection: PostgresConnection): void {
    const usable = connection.client.isConnected && connection.client.readyStatus === 'I';
    if (!usable || this.closed) {
      void this.dispose(connection).then(() => this.replaceForWaiter());
      return;
    }
    const waiter = this.waiting.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(connection);
      return;
    }
    connection.idleTimer = setTimeout(() => {
      const index = this.idle.indexOf(connection);
      if (index === -1) return;
      this.idle.splice(index, 1);
      void this.dispose(connection);
    }, this.options.idleTimeoutMs ?? 60_000);
    connection.idleTimer.unref?.();
    this.idle.push(connection);
  }

  /** A connection was lost while others wait for one: open a new one for the first in line. */
  private replaceForWaiter(): void {
    if (this.closed || this.open >= this.max) return;
    const waiter = this.waiting.shift();
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.acquire().then(waiter.resolve, waiter.reject);
  }

  private async dispose(connection: PostgresConnection): Promise<void> {
    clearTimeout(connection.idleTimer);
    try {
      if (connection.client.isConnected) await connection.client.close();
    } catch {
      connection.client.destroy();
    } finally {
      this.forget();
    }
  }

  private forget(): void {
    this.open--;
    if (this.closed && this.open === 0) this.onDrained?.();
  }
}
