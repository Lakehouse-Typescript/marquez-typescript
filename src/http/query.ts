import { HttpError, InvalidArgumentError, NotFoundError, ValidationError } from '../util/errors.ts';
import { formatInstant, parseInstant, parseOffsetTime } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import { isBlank, parseUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';

/** Reads the values of one query parameter. Problems that are found together are reported together. */
export type QueryParam<T> = (values: readonly string[], name: string, errors: string[]) => T;

export type QuerySpec = Readonly<Record<string, QueryParam<unknown>>>;
export type QueryValues<Spec extends QuerySpec> = { readonly [Name in keyof Spec]: ReturnType<Spec[Name]> };

const INT = /^[+-]?\d+$/;
const notFound = (): never => {
  throw new NotFoundError('HTTP 404 Not Found');
};

/** The first value. A parameter without a value counts as missing. */
const first = (values: readonly string[]): string | undefined => values[0] || undefined;

export function integer(fallback: number, least?: number): QueryParam<number> {
  return (values, name, errors) => {
    const text = first(values);
    if (text === undefined) return fallback;
    const value = Number(text);
    if (!INT.test(text) || value > 2147483647 || value < -2147483648) return notFound();
    if (least !== undefined && value < least) errors.push(`query param ${name} must be greater than or equal to ${least}`);
    return value;
  };
}

export const flag: QueryParam<boolean> = (values) => first(values)?.toLowerCase() === 'true';

export const optionalText: QueryParam<string | undefined> = first;

/** Text that has to be there. */
export const requiredText: QueryParam<string> = (values, name, errors) => {
  const text = first(values);
  if (text === undefined || isBlank(text)) errors.push(`query param ${name} must not be blank`);
  return text ?? '';
};

const toChoice = <T extends string>(choices: readonly T[], text: string, name: string): T => {
  const choice = choices.find((known) => known === text.toUpperCase());
  if (choice === undefined) throw new HttpError(400, `query param ${name} must be one of [${choices.join(', ')}]`);
  return choice;
};

export function choice<const T extends string>(choices: readonly T[]): QueryParam<T | undefined>;
export function choice<const T extends string>(choices: readonly T[], fallback: T): QueryParam<T>;
export function choice<const T extends string>(choices: readonly T[], fallback?: T): QueryParam<T | undefined> {
  return (values, name) => {
    const text = first(values);
    return text === undefined ? fallback : toChoice(choices, text, name);
  };
}

/** A parameter that can be repeated. */
export function choices<const T extends string>(all: readonly T[]): QueryParam<T[]> {
  return (values, name) => values.filter((value) => value !== '').map((value) => toChoice(all, value, name));
}

/** A parameter that has to be there. */
export function required<T>(param: QueryParam<T | undefined>): QueryParam<T> {
  return (values, name, errors) => {
    if (first(values) === undefined) errors.push(`query param ${name} must not be null`);
    return param(values, name, errors) as T;
  };
}

export const uuid: QueryParam<Uuid | undefined> = (values) => {
  const text = first(values);
  try {
    return text === undefined ? undefined : parseUuid(text);
  } catch {
    return notFound();
  }
};

/** A point in time such as `2024-01-02T03:04:05Z` or `2024-01-02T03:04+02:00`. */
export function time(fallback: Instant): QueryParam<Instant> {
  return (values, name) => {
    const text = first(values);
    if (text === undefined) return fallback;
    // An unescaped plus sign arrives as a space.
    const moment = parseOffsetTime(text) ?? parseOffsetTime(text.replace(/ (?=\d\d(?::?\d\d)?$)/, '+'));
    if (!moment) throw new InvalidArgumentError(`query param ${name} must be a date and time with an offset, not '${text}'`);
    return formatInstant(moment);
  };
}

/** An instant such as `2024-01-02T03:04:05Z`. */
export const instant: QueryParam<Instant | undefined> = (values, name) => {
  const text = first(values);
  if (text === undefined) return undefined;
  const moment = parseInstant(text);
  if (!moment) throw new InvalidArgumentError(`query param ${name} must be an instant like 2024-01-02T03:04:05Z, not '${text}'`);
  return formatInstant(moment);
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A day such as `2024-01-02`. */
export const day: QueryParam<string | undefined> = (values, name, errors) => {
  const text = first(values);
  if (text === undefined) return undefined;
  if (!DAY.test(text)) errors.push(`query param ${name} must match "^\\d{4}-\\d{2}-\\d{2}$"`);
  else if (parseInstant(`${text}T00:00:00Z`) === undefined) errors.push(`query param ${name} must be a day that exists`);
  return text;
};

export function readQuery<Spec extends QuerySpec>(spec: Spec, sent: URLSearchParams): QueryValues<Spec> {
  const errors: string[] = [];
  const out: Record<string, unknown> = {};
  for (const [name, param] of Object.entries(spec)) out[name] = param(sent.getAll(name), name, errors);
  if (errors.length > 0) throw new ValidationError(errors, 400);
  return out as QueryValues<Spec>;
}
