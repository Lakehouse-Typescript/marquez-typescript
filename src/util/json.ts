import { JsonMappingError } from './errors.ts';

export type Json = null | boolean | number | string | RawNumber | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json | undefined;
}

/**
 * A number whose text differs from what JavaScript would print, such as `1.0` or an integer above 2^53.
 * It is created with `JSON.rawJSON` where the runtime has it, so `JSON.stringify` writes it unchanged.
 */
export interface RawNumber {
  readonly rawJSON: string;
}

interface RawJsonSupport {
  rawJSON?: (text: string) => RawNumber;
  isRawJSON?: (value: unknown) => boolean;
}
const native = JSON as unknown as RawJsonSupport;
const hasRawJson = typeof native.rawJSON === 'function';

class FallbackRawNumber implements RawNumber {
  readonly rawJSON: string;
  constructor(text: string) {
    this.rawJSON = text;
  }
}

export function rawNumber(text: string): RawNumber {
  return hasRawJson ? native.rawJSON!(text) : new FallbackRawNumber(text);
}

export function isRawNumber(value: unknown): value is RawNumber {
  if (typeof value !== 'object' || value === null) return false;
  return hasRawJson ? native.isRawJSON!(value) : value instanceof FallbackRawNumber;
}

export function isJsonObject(value: unknown): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isRawNumber(value);
}

/** The text of a string, a number or a boolean. */
export function scalarText(value: Json): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return isRawNumber(value) ? value.rawJSON : undefined;
}

/** Names a value in an error message. */
export function describeJson(value: Json): string {
  return Array.isArray(value) ? 'an array' : isJsonObject(value) ? 'an object' : `'${scalarText(value) ?? 'null'}'`;
}

/**
 * The text of a floating point number as the reference server prints it: always with a fraction, and with an
 * exponent below 10^-3 and from 10^7 on.
 */
export function formatDouble(value: number): string {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? '"NaN"' : value > 0 ? '"Infinity"' : '"-Infinity"';
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const abs = Math.abs(value);
  if (abs >= 1e-3 && abs < 1e7) {
    const text = String(value);
    return text.includes('.') ? text : `${text}.0`;
  }
  const [mantissa, exponent] = value.toExponential().split('e') as [string, string];
  return `${mantissa.includes('.') ? mantissa : `${mantissa}.0`}E${exponent.replace('+', '')}`;
}

function numberFromLexeme(lexeme: string): number | RawNumber {
  if (/[.eE]/.test(lexeme)) {
    const value = Number(lexeme);
    const text = formatDouble(value);
    if (text.startsWith('"')) return rawNumber(lexeme);
    return text === String(value) ? value : rawNumber(text);
  }
  const value = Number(lexeme);
  if (Number.isSafeInteger(value)) return value === 0 ? 0 : value;
  return rawNumber(lexeme);
}

// Finds numbers that need the exact parser: a fraction, an exponent or 16 and more digits right after a
// key's colon, a comma or an opening bracket.
const NEEDS_EXACT_PARSER = /(?:"\s*:|[[,])\s*-?\d+(?:[.eE]|(?<=\d{16}))|^\s*-?\d+(?:[.eE]|(?<=\d{16}))/;

/** Parses JSON and keeps the exact value of every number. */
export function parseJson(text: string): Json {
  try {
    if (!NEEDS_EXACT_PARSER.test(text)) return JSON.parse(text) as Json;
    return new ExactParser(text).parse();
  } catch (error) {
    throw new JsonMappingError(error instanceof Error ? error.message : String(error));
  }
}

const MAX_DEPTH = 1000;

function isDeeper(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null || isRawNumber(value)) return false;
  if (depth === 0) return true;
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => isDeeper(item, depth - 1));
}

/** Parses JSON that somebody sent. Lists and objects can be up to 1,000 levels deep. */
export function parseSentJson(text: string): Json {
  const value = parseJson(text);
  if (isDeeper(value, MAX_DEPTH)) throw new JsonMappingError(`The document is nested more than ${MAX_DEPTH} levels deep`);
  return value;
}

const SPACE = 0x20;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

class ExactParser {
  private position = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  parse(): Json {
    this.skipSpace();
    const value = this.value();
    this.skipSpace();
    if (this.position < this.text.length) this.fail();
    return value;
  }

  private fail(): never {
    const at = this.position;
    if (at >= this.text.length) throw new SyntaxError('Unexpected end of JSON input');
    throw new SyntaxError(`Unexpected token '${this.text[at]}' at position ${at}`);
  }

  private skipSpace(): void {
    for (;;) {
      const code = this.text.charCodeAt(this.position);
      if (code !== SPACE && code !== LF && code !== CR && code !== TAB) return;
      this.position++;
    }
  }

  private value(): Json {
    const text = this.text;
    switch (text[this.position]) {
      case '{':
        return this.object();
      case '[':
        return this.array();
      case '"':
        return this.string();
      case 't':
        return this.keyword('true', true);
      case 'f':
        return this.keyword('false', false);
      case 'n':
        return this.keyword('null', null);
      default: {
        NUMBER.lastIndex = this.position;
        const match = NUMBER.exec(text);
        if (match === null) this.fail();
        this.position = NUMBER.lastIndex;
        return numberFromLexeme(match[0]);
      }
    }
  }

  private keyword<T extends Json>(word: string, value: T): T {
    if (!this.text.startsWith(word, this.position)) this.fail();
    this.position += word.length;
    return value;
  }

  private object(): Json {
    const out: Record<string, Json> = {};
    this.position++;
    this.skipSpace();
    if (this.text[this.position] === '}') {
      this.position++;
      return out;
    }
    for (;;) {
      if (this.text.charCodeAt(this.position) !== QUOTE) this.fail();
      const key = this.string();
      this.skipSpace();
      if (this.text[this.position] !== ':') this.fail();
      this.position++;
      this.skipSpace();
      setKey(out, key, this.value());
      this.skipSpace();
      const next = this.text[this.position];
      if (next === ',') {
        this.position++;
        this.skipSpace();
      } else if (next === '}') {
        this.position++;
        return out;
      } else {
        this.fail();
      }
    }
  }

  private array(): Json {
    const out: Json[] = [];
    this.position++;
    this.skipSpace();
    if (this.text[this.position] === ']') {
      this.position++;
      return out;
    }
    for (;;) {
      out.push(this.value());
      this.skipSpace();
      const next = this.text[this.position];
      if (next === ',') {
        this.position++;
        this.skipSpace();
      } else if (next === ']') {
        this.position++;
        return out;
      } else {
        this.fail();
      }
    }
  }

  private string(): string {
    const text = this.text;
    const start = this.position + 1;
    let at = start;
    for (;;) {
      const code = text.charCodeAt(at);
      if (code === QUOTE) {
        this.position = at + 1;
        return text.slice(start, at);
      }
      if (code === BACKSLASH || code < 0x20 || code !== code) break;
      at++;
    }
    // Escapes are rare: find the end of the literal and let the built-in parser decode it.
    while (at < text.length && text.charCodeAt(at) !== QUOTE) at += text.charCodeAt(at) === BACKSLASH ? 2 : 1;
    if (at >= text.length) {
      this.position = text.length;
      this.fail();
    }
    const value = JSON.parse(text.slice(start - 1, at + 1)) as string;
    this.position = at + 1;
    return value;
  }
}

/** Sets an own property, also for the key `__proto__`. */
export function setKey(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  } else {
    target[key] = value;
  }
}

function plainStringify(value: unknown): string | undefined {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'bigint':
      return value.toString();
    case 'object': {
      if (value instanceof FallbackRawNumber) return value.rawJSON;
      if (Array.isArray(value)) return `[${value.map((item) => plainStringify(item) ?? 'null').join(',')}]`;
      const convert = (value as { toJSON?: unknown }).toJSON;
      if (typeof convert === 'function') return plainStringify((convert as () => unknown).call(value));
      const parts: string[] = [];
      for (const key of Object.keys(value)) {
        const text = plainStringify((value as Record<string, unknown>)[key]);
        if (text !== undefined) parts.push(`${JSON.stringify(key)}:${text}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      return JSON.stringify(value);
  }
}

/** Writes JSON; the inverse of {@link parseJson}. */
export function stringifyJson(value: unknown): string {
  return (hasRawJson ? JSON.stringify(value) : plainStringify(value)) ?? 'null';
}

/** A copy without `null` members of objects, at any depth. `null` items of arrays stay. */
export function withoutNulls(value: Json): Json {
  if (typeof value !== 'object' || value === null || isRawNumber(value)) return value;
  if (Array.isArray(value)) return value.map(withoutNulls);
  const out: Record<string, Json> = {};
  for (const key of Object.keys(value)) {
    const member = (value as JsonObject)[key];
    if (member !== null && member !== undefined) setKey(out, key, withoutNulls(member));
  }
  return out;
}
