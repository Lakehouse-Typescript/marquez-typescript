import type { Row } from '../db/driver.ts';
import { parseArray } from '../db/sql.ts';
import { isJsonObject, parseJson } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { instantFromPostgres } from '../util/time.ts';
import type { Instant } from '../util/time.ts';

/** The value of a column that is never null. */
export function text(row: Row, column: string): string {
  const value = row[column];
  if (value == null) throw new Error(`Column '${column}' has no value`);
  return value;
}

export function textOrNull(row: Row, column: string): string | null {
  return row[column] ?? null;
}

export function isTrue(row: Row, column: string): boolean {
  return row[column] === 't';
}

export function instant(row: Row, column: string): Instant {
  return instantFromPostgres(text(row, column));
}

export function instantOrNull(row: Row, column: string): Instant | null {
  const value = row[column];
  return value == null ? null : instantFromPostgres(value);
}

/** The values of an array column without nulls. */
export function list(row: Row, column: string): string[] {
  const value = row[column];
  return value == null ? [] : parseArray(value).filter((item) => item !== null);
}

/** The JSON objects of an array in a JSON column. */
export function jsonObjects(row: Row, column: string): Record<string, Json>[] {
  const value = row[column];
  if (value == null) return [];
  const items = parseJson(value);
  return Array.isArray(items) ? items.filter(isJsonObject) : [];
}

export function jsonObject(row: Row, column: string): Record<string, Json> {
  const value = row[column];
  if (value == null) return {};
  const object = parseJson(value);
  return isJsonObject(object) ? object : {};
}

/** Groups rows by the value of a column. */
export function groupBy<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}
