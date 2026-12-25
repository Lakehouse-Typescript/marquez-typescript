import { InvalidArgumentError } from './errors.ts';

/** A point in time in UTC as ISO 8601 text with 0, 3, 6 or 9 fraction digits: `2024-01-02T03:04:05.120Z`. */
export type Instant = string;

export interface Moment {
  /** Seconds since 1970-01-01T00:00:00Z. */
  readonly seconds: number;
  /** 0 to 999,999,999. */
  readonly nanos: number;
}

let anchorWall = 0;
let anchorPrecise = 0;
let lastMicros = 0;

/** The current time with microseconds. Two calls never return the same value. */
export function now(): Instant {
  const wall = Date.now();
  const precise = performance.now();
  if (Math.abs(anchorWall + (precise - anchorPrecise) - wall) > 2) {
    anchorWall = wall;
    anchorPrecise = precise;
  }
  let micros = Math.floor((anchorWall + (precise - anchorPrecise)) * 1000);
  if (micros <= lastMicros && lastMicros - micros < 1000) micros = lastMicros + 1;
  lastMicros = micros;
  const seconds = Math.floor(micros / 1e6);
  return formatInstant({ seconds, nanos: (micros - seconds * 1e6) * 1000 });
}

const two = (value: number): string => (value < 10 ? `0${value}` : String(value));

function year(value: number): string {
  if (value > 9999) return `+${value}`;
  if (value < 0) return `-${String(-value).padStart(4, '0')}`;
  return String(value).padStart(4, '0');
}

function dateParts(moment: Moment): { date: string; hour: number; minute: number; second: number } {
  const date = new Date(moment.seconds * 1000);
  if (Number.isNaN(date.getTime())) throw new InvalidArgumentError('Instant exceeds the supported range');
  return {
    date: `${year(date.getUTCFullYear())}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`,
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

function groupedFraction(nanos: number): string {
  if (nanos === 0) return '';
  const digits = String(nanos).padStart(9, '0');
  if (nanos % 1_000_000 === 0) return `.${digits.slice(0, 3)}`;
  if (nanos % 1000 === 0) return `.${digits.slice(0, 6)}`;
  return `.${digits}`;
}

/** `2024-01-02T03:04:05.120Z`: the fraction has 0, 3, 6 or 9 digits. */
export function formatInstant(moment: Moment): Instant {
  const { date, hour, minute, second } = dateParts(moment);
  return `${date}T${two(hour)}:${two(minute)}:${two(second)}${groupedFraction(moment.nanos)}Z`;
}

/** `2024-01-02T03:04:05.12Z`: the fraction has no trailing zeros. Used inside stored events. */
export function formatEventTime(moment: Moment): string {
  const { date, hour, minute, second } = dateParts(moment);
  const fraction = moment.nanos === 0 ? '' : `.${String(moment.nanos).padStart(9, '0').replace(/0+$/, '')}`;
  return `${date}T${two(hour)}:${two(minute)}:${two(second)}${fraction}Z`;
}

/** `2024-01-02T03:04Z`: seconds are left out when they are zero. Used for run arguments. */
export function formatShortTime(moment: Moment): string {
  const { date, hour, minute, second } = dateParts(moment);
  const time = `${date}T${two(hour)}:${two(minute)}`;
  if (second === 0 && moment.nanos === 0) return `${time}Z`;
  return `${time}:${two(second)}${groupedFraction(moment.nanos)}Z`;
}

const LOCAL_DATE_TIME =
  /^([+-]?\d{4,10})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{0,9}))?)?(?:(Z)|([+-])(\d{1,2})(?::?(\d\d)(?::?(\d\d))?)?)?$/i;

function daysInMonth(yearValue: number, month: number): number {
  if (month === 2) return yearValue % 4 === 0 && (yearValue % 100 !== 0 || yearValue % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

interface ParsedTime extends Moment {
  readonly hasOffset: boolean;
  readonly hasSeconds: boolean;
}

function parseTime(text: string): ParsedTime | undefined {
  const match = LOCAL_DATE_TIME.exec(text);
  if (match === null) return undefined;
  const yearText = match[1]!;
  const digits = yearText.replace(/^[+-]/, '').length;
  if (digits > 4 !== yearText.startsWith('+') && !yearText.startsWith('-')) return undefined;
  const yearValue = Number(yearText);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(yearValue, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(yearValue, month - 1, day);
  let seconds = date.getTime() / 1000 + hour * 3600 + minute * 60 + second;
  if (!Number.isFinite(seconds)) return undefined;
  const hasOffset = match[8] !== undefined || match[9] !== undefined;
  if (match[9] !== undefined) {
    const offsetMinutes = Number(match[11] ?? 0);
    const offsetSeconds = Number(match[12] ?? 0);
    const offset = Number(match[10]) * 3600 + offsetMinutes * 60 + offsetSeconds;
    if (offset > 18 * 3600 || offsetMinutes > 59 || offsetSeconds > 59) return undefined;
    seconds -= match[9] === '-' ? -offset : offset;
  }
  const nanos = Number((match[7] ?? '').padEnd(9, '0'));
  return { seconds, nanos, hasOffset, hasSeconds: match[6] !== undefined };
}

/** Reads an event time. A missing offset means UTC. */
export function parseEventTime(text: string): Moment | undefined {
  const parsed = parseTime(text);
  return parsed && { seconds: parsed.seconds, nanos: parsed.nanos };
}

/** Reads a time that has to carry `Z` or an offset. */
export function parseOffsetTime(text: string): Moment | undefined {
  const parsed = parseTime(text.replace(/\[[A-Za-z0-9/_+-]+\]$/, ''));
  return parsed?.hasOffset ? { seconds: parsed.seconds, nanos: parsed.nanos } : undefined;
}

/** Reads `2024-01-02T03:04:05Z`, with or without a fraction. */
export function parseInstant(text: string): Moment | undefined {
  const parsed = parseTime(text);
  return parsed?.hasOffset && parsed.hasSeconds ? { seconds: parsed.seconds, nanos: parsed.nanos } : undefined;
}

export function toInstant(text: string): Instant {
  const moment = parseInstant(text);
  if (!moment) throw new InvalidArgumentError(`Text '${text}' could not be parsed as an instant`);
  return formatInstant(moment);
}

/** Reads seconds since 1970, with or without a fraction. */
export function epochSeconds(text: string): Moment {
  const [whole = '0', fraction = ''] = (/e/i.test(text) ? Number(text).toFixed(9) : text).split('.');
  const nanos = Number(fraction.slice(0, 9).padEnd(9, '0'));
  if (whole.startsWith('-') && nanos > 0) return { seconds: Number(whole) - 1, nanos: 1e9 - nanos };
  return { seconds: Number(whole), nanos };
}

/** Converts PostgreSQL's text form in a UTC session, for both timestamp types. */
export function instantFromPostgres(text: string): Instant {
  const length = text.length;
  if (length >= 19 && length <= 29 && text.charCodeAt(4) === 0x2d && !text.endsWith('C')) {
    let end = length;
    if (text.endsWith('+00')) end -= 3;
    const plus = text.lastIndexOf('+', end - 1);
    if (plus === -1 && text.lastIndexOf('-') === 7) {
      const head = `${text.slice(0, 10)}T${text.slice(11, 19)}`;
      if (end === 19) return `${head}Z`;
      const fraction = text.slice(20, end);
      return `${head}.${fraction.padEnd(fraction.length <= 3 ? 3 : 6, '0')}Z`;
    }
  }
  return uncommonInstantFromPostgres(text);
}

function uncommonInstantFromPostgres(text: string): Instant {
  if (text === 'infinity') return '+292278994-08-17T07:12:55.807Z';
  if (text === '-infinity') return '-292275055-05-16T16:47:04.192Z';
  const match = /^(\d+)-(\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)([+-]\d\d(?::\d\d){0,2})?( BC)?$/.exec(text);
  if (!match) throw new Error(`Unexpected timestamp '${text}'`);
  const [, yearText, day, time, offset, bc] = match;
  let yearValue = Number(yearText);
  if (bc) yearValue = 1 - yearValue;
  const parsed = parseTime(`${year(yearValue)}-${day}T${time}${offset ?? 'Z'}`);
  if (!parsed) throw new Error(`Unexpected timestamp '${text}'`);
  return formatInstant(parsed);
}

export function momentOf(instant: Instant): Moment {
  const moment = parseTime(instant);
  if (!moment) throw new InvalidArgumentError(`Text '${instant}' could not be parsed as an instant`);
  return moment;
}

/** Whole milliseconds from `start` to `end`. */
export function millisBetween(start: Instant, end: Instant): number {
  const a = momentOf(start);
  const b = momentOf(end);
  return Math.trunc((b.seconds - a.seconds) * 1000 + (b.nanos - a.nanos) / 1e6);
}

export function compareInstants(a: Instant, b: Instant): number {
  const x = momentOf(a);
  const y = momentOf(b);
  return x.seconds - y.seconds || x.nanos - y.nanos;
}
