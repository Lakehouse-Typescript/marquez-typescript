import type { Queryable, Row, SqlValue } from './driver.ts';

export type Bindings = Readonly<Record<string, SqlValue | undefined>>;

/**
 * A statement with `:name` parameters. Every occurrence becomes a parameter of its own, so one name can stand
 * for values of different column types.
 */
export class Statement {
  readonly text: string;
  readonly names: readonly string[];

  constructor(sql: string) {
    const names: string[] = [];
    let text = '';
    const token = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|::|:([A-Za-z_]\w*)/g;
    let last = 0;
    for (const match of sql.matchAll(token)) {
      if (match[1] === undefined) continue;
      names.push(match[1]);
      text += `${sql.slice(last, match.index)}$${names.length}`;
      last = match.index + match[0].length;
    }
    this.text = text + sql.slice(last);
    this.names = names;
  }

  private values(bindings: Bindings): SqlValue[] {
    return this.names.map((name) => {
      const value = bindings[name];
      if (value === undefined && !(name in bindings)) throw new Error(`Missing SQL parameter '${name}'`);
      return value ?? null;
    });
  }

  async all(db: Queryable, bindings: Bindings = {}): Promise<readonly Row[]> {
    return (await db.query(this.text, this.values(bindings))).rows;
  }

  async first(db: Queryable, bindings: Bindings = {}): Promise<Row | undefined> {
    return (await this.all(db, bindings))[0];
  }

  /** Runs the statement and returns the number of changed rows. */
  async run(db: Queryable, bindings: Bindings = {}): Promise<number> {
    return (await db.query(this.text, this.values(bindings))).rowCount;
  }

  /** The first column of the first row as a number. */
  async count(db: Queryable, bindings: Bindings = {}): Promise<number> {
    const row = await this.first(db, bindings);
    return Number(row ? Object.values(row)[0] : 0);
  }

  async exists(db: Queryable, bindings: Bindings = {}): Promise<boolean> {
    const row = await this.first(db, bindings);
    return row !== undefined && Object.values(row)[0] === 't';
  }
}

export function sql(strings: TemplateStringsArray, ...parts: readonly string[]): Statement {
  return new Statement(String.raw({ raw: strings.map((text) => text) }, ...parts));
}

/** A PostgreSQL array literal. */
export function arrayLiteral(items: readonly (string | null)[]): string {
  return `{${items.map((item) => (item === null ? 'NULL' : `"${item.replace(/(["\\])/g, '\\$1')}"`)).join(',')}}`;
}

/** Reads the text form of a one-dimensional PostgreSQL array. */
export function parseArray(text: string): (string | null)[] {
  return parseNestedArray(text) as (string | null)[];
}

type Nested = string | null | Nested[];

/** Reads the text form of a PostgreSQL array of any dimension. */
export function parseNestedArray(text: string): Nested[] {
  let at = 0;
  const array = (): Nested[] => {
    const out: Nested[] = [];
    at++;
    if (text[at] === '}') {
      at++;
      return out;
    }
    for (;;) {
      if (text[at] === '{') {
        out.push(array());
      } else if (text[at] === '"') {
        let value = '';
        at++;
        while (text[at] !== '"') {
          if (text[at] === '\\') at++;
          value += text[at++];
        }
        at++;
        out.push(value);
      } else {
        const start = at;
        while (text[at] !== ',' && text[at] !== '}') at++;
        const value = text.slice(start, at);
        out.push(value === 'NULL' ? null : value);
      }
      if (text[at++] === '}') return out;
    }
  };
  return array();
}

/** `($1, $2), ($3, $4)` for an `INSERT` of several rows, starting at parameter `first`. */
export function placeholders(rows: number, columns: number, first = 1): string {
  let index = first;
  return Array.from({ length: rows }, () => `(${Array.from({ length: columns }, () => `$${index++}`).join(', ')})`).join(', ');
}
