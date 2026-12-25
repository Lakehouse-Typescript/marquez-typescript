import { JsonMappingError, ValidationError } from '../util/errors.ts';
import { describeJson, isJsonObject, scalarText, setKey } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { epochSeconds, formatInstant, parseOffsetTime } from '../util/time.ts';
import type { Instant } from '../util/time.ts';
import { toUrl } from '../util/uri.ts';
import { isBlank, toUuid } from '../util/uuid.ts';
import type { Uuid } from '../util/uuid.ts';

/** Reads the members of a JSON object. Members that no method asks for are ignored. */
export class JsonReader {
  private readonly object: Readonly<Record<string, Json>>;
  private readonly path: string;

  constructor(value: Json, path = '') {
    if (value === null && path === '') throw new ValidationError(['The request body must not be null']);
    if (!isJsonObject(value)) {
      throw new JsonMappingError(`${path === '' ? 'The request body' : `'${path}'`} must be an object, not ${describeJson(value)}`);
    }
    this.object = value;
    this.path = path;
  }

  private at(name: string): string {
    return this.path === '' ? name : `${this.path}.${name}`;
  }

  private member(name: string): Json {
    return this.object[name] ?? null;
  }

  private toText(value: Json, path: string): string {
    const text = scalarText(value);
    if (text === undefined) throw new JsonMappingError(`'${path}' must be a string, not ${describeJson(value)}`);
    return text;
  }

  optionalText(name: string): string | null {
    const value = this.member(name);
    return value === null ? null : this.toText(value, this.at(name));
  }

  /** Text that is not blank. */
  name(name: string): string {
    const text = this.optionalText(name);
    if (text === null) throw new JsonMappingError(`'${this.at(name)}' must not be null`);
    if (isBlank(text)) throw new JsonMappingError(`'${this.at(name)}' must not be blank`);
    return text;
  }

  choice<T extends string>(name: string, choices: readonly T[]): T {
    const text = this.name(name);
    const choice = choices.find((known) => known === text.toUpperCase());
    if (choice === undefined) throw new JsonMappingError(`'${this.at(name)}' must be one of [${choices.join(', ')}], not '${text}'`);
    return choice;
  }

  optionalUuid(name: string): Uuid | null {
    const text = this.optionalText(name);
    if (text === null || text === '') return null;
    try {
      return toUuid(text);
    } catch {
      throw new JsonMappingError(`'${this.at(name)}' must be a UUID, not '${text}'`);
    }
  }

  optionalUrl(name: string): string | null {
    const text = this.optionalText(name);
    if (text === null) return null;
    const url = toUrl(text);
    if (url === null) throw new JsonMappingError(`'${this.at(name)}' must be a URL, not '${text}'`);
    return url;
  }

  /** An ISO 8601 date and time with an offset, or seconds since 1970. */
  optionalInstant(name: string): Instant | null {
    const text = this.optionalText(name);
    if (text === null || text === '') return null;
    const moment = /^-?\d+(\.\d+)?$/.test(text) ? epochSeconds(text) : parseOffsetTime(text);
    if (!moment) throw new JsonMappingError(`'${this.at(name)}' must be a date and time with an offset, not '${text}'`);
    return formatInstant(moment);
  }

  private items(name: string): readonly Json[] | null {
    const value = this.member(name);
    if (value === null) return null;
    if (!Array.isArray(value)) throw new JsonMappingError(`'${this.at(name)}' must be an array, not ${describeJson(value)}`);
    return value;
  }

  /** Objects of an array, which is empty when it is missing. */
  objects<T>(name: string, read: (reader: JsonReader) => T): T[] {
    return (this.items(name) ?? []).map((item, i) => read(new JsonReader(item, `${this.at(name)}[${i}]`)));
  }

  requiredObjects<T>(name: string, read: (reader: JsonReader) => T): T[] {
    if (this.items(name) === null) throw new JsonMappingError(`'${this.at(name)}' must not be null`);
    return this.objects(name, read);
  }

  /** Different names of an array, which is empty when it is missing. */
  names(name: string): string[] {
    const names = (this.items(name) ?? []).map((item, i) => {
      const text = this.toText(item, `${this.at(name)}[${i}]`);
      if (isBlank(text)) throw new JsonMappingError(`'${this.at(name)}[${i}]' must not be blank`);
      return text;
    });
    return [...new Set(names)];
  }

  /** The members of an object as text. Members without a value are left out. */
  textMap(name: string): Record<string, string> {
    const value = this.member(name);
    if (value === null) return {};
    if (!isJsonObject(value)) throw new JsonMappingError(`'${this.at(name)}' must be an object, not ${describeJson(value)}`);
    const out: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== null) setKey(out, key, this.toText(item, `${this.at(name)}.${key}`));
    }
    return out;
  }
}
