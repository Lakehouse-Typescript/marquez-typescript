import type { Queryable, Row, SqlValue } from '../db/driver.ts';
import { arrayLiteral } from '../db/sql.ts';
import type { Statement } from '../db/sql.ts';
import { groupBy, text } from '../store/rows.ts';

type Load = (key: SqlValue | undefined) => Promise<readonly Row[]>;

/**
 * Reads rows by key for one request. All keys that resolvers ask for in the same turn go into one query, and no
 * key is read twice. A statement takes the keys as the array `:keys` and returns the key of each row as `key`.
 */
export class Loaders {
  private readonly db: Queryable;
  private readonly deadline: number;
  private readonly timeout: number;
  private readonly loads = new Map<Statement, Load>();

  /** No query starts later than `timeout` milliseconds from now. */
  constructor(db: Queryable, timeout: number) {
    this.db = db;
    this.timeout = timeout;
    this.deadline = performance.now() + timeout;
  }

  /** Runs a statement that needs no batching. */
  all(statement: Statement, bindings: Readonly<Record<string, SqlValue>> = {}): Promise<readonly Row[]> {
    this.checkTime();
    return statement.all(this.db, bindings);
  }

  /** The rows of a key in the order of the statement. */
  many(statement: Statement, key: SqlValue | undefined): Promise<readonly Row[]> {
    let load = this.loads.get(statement);
    if (!load) this.loads.set(statement, (load = this.loader(statement)));
    return load(key);
  }

  async one(statement: Statement, key: SqlValue | undefined): Promise<Row | null> {
    return (await this.many(statement, key))[0] ?? null;
  }

  private checkTime(): void {
    if (performance.now() > this.deadline) throw new TimeoutError(this.timeout);
  }

  private loader(statement: Statement): Load {
    const known = new Map<string, Promise<readonly Row[]>>();
    let waiting: string[] = [];
    let batch: Promise<Map<string, Row[]>> | undefined;
    const readBatch = async (): Promise<Map<string, Row[]>> => {
      // Resolvers of the same level run in several microtasks, so the batch is closed after all of them.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const keys = waiting;
      waiting = [];
      batch = undefined;
      return groupBy(await this.all(statement, { keys: arrayLiteral(keys) }), (row) => text(row, 'key'));
    };
    return (key) => {
      if (key == null) return Promise.resolve([]);
      const id = String(key);
      let rows = known.get(id);
      if (!rows) {
        waiting.push(id);
        batch ??= readBatch();
        rows = batch.then((found) => found.get(id) ?? []);
        known.set(id, rows);
      }
      return rows;
    };
  }
}

export class TimeoutError extends Error {
  override readonly name = 'TimeoutError';

  constructor(timeout: number) {
    super(`Execution canceled because timeout of ${timeout} millis was reached`);
  }
}
