/** A result row: column names with PostgreSQL's text form of each value. */
export type Row = Readonly<Record<string, string | null>>;

export type SqlValue = string | number | boolean | null;

export interface QueryResult {
  readonly rows: readonly Row[];
  /** The number of rows the statement returned or changed. */
  readonly rowCount: number;
}

/** Runs statements with `$1` parameters. */
export interface Queryable {
  query(text: string, params?: readonly SqlValue[]): Promise<QueryResult>;
}

/** One connection that is held for the duration of a callback. */
export interface Session extends Queryable {
  /** Runs one or more statements without parameters. */
  execute(script: string): Promise<void>;
  /** Runs `work` in a transaction of this connection. */
  transaction<T>(work: (tx: Session) => Promise<T>): Promise<T>;
}

/** The storage behind the server. Implement it to bring your own PostgreSQL driver. */
export interface Database extends Queryable {
  /** Runs `work` in a transaction: commits when it resolves, rolls back when it rejects. */
  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
  /** Runs `work` on one connection without opening a transaction. */
  session<T>(work: (session: Session) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** The SQLSTATE of a database error, such as `23505` for a unique violation. */
export function sqlState(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/** Turns value arrays into objects. When a column name repeats, the first one is kept. */
export function toRows(columns: readonly string[], values: readonly (readonly (string | null)[])[]): Row[] {
  const picked: [string, number][] = [];
  columns.forEach((name, index) => {
    if (!picked.some(([known]) => known === name)) picked.push([name, index]);
  });
  return values.map((cells) => {
    const row: Record<string, string | null> = {};
    for (const [name, index] of picked) row[name] = cells[index] ?? null;
    return row;
  });
}
