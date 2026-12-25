import { InvalidArgumentError } from './errors.ts';
import { md5, utf8 } from './hash.ts';

export type Uuid = string;

const CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const MAX_LONG = 0x7fff_ffff_ffff_ffffn;

export function randomUuid(): Uuid {
  return globalThis.crypto.randomUUID();
}

function format(bytes: Uint8Array): Uuid {
  let out = '';
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
    out += HEX[bytes[i]!];
  }
  return out;
}

/** A version 3 UUID over the given bytes without a namespace prefix, like Java's `nameUUIDFromBytes`. */
export function nameUuidFromBytes(data: Uint8Array): Uuid {
  const hash = md5(data);
  hash[6] = (hash[6]! & 0x0f) | 0x30;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return format(hash);
}

/**
 * Reads a UUID the way the reference server does: case does not matter, and shortened groups such as
 * `1-2-3-4-5` are filled up with zeros.
 */
export function parseUuid(text: string): Uuid {
  if (CANONICAL.test(text)) return text;
  if (text.length > 36) throw new InvalidArgumentError('UUID string too large');
  const parts = text.split('-');
  if (parts.length !== 5) throw new InvalidArgumentError(`Invalid UUID string: ${text}`);
  const widths = [8, 4, 4, 4, 12];
  return parts
    .map((part, i) => {
      if (!/^\+?[0-9a-fA-F]+$/.test(part)) throw new InvalidArgumentError(`Invalid UUID string: ${text}`);
      const value = BigInt(`0x${part.replace('+', '')}`);
      if (value > MAX_LONG) throw new InvalidArgumentError(`Invalid UUID string: ${text}`);
      const width = widths[i]!;
      return (value & ((1n << BigInt(width * 4)) - 1n)).toString(16).padStart(width, '0');
    })
    .join('-');
}

export function isUuid(text: string): boolean {
  try {
    parseUuid(text);
    return true;
  } catch {
    return false;
  }
}

/** Reads a UUID that has to be written in full (36 characters). */
export function toUuid(text: string): Uuid {
  if (isBlank(text)) throw new InvalidArgumentError('uuidString must not be blank or empty');
  if (text.length !== 36) throw new InvalidArgumentError('uuidString length must = 36');
  return parseUuid(text);
}

// NAMESPACE_URL of RFC 4122, which the OpenLineage Airflow integration also uses for run ids.
const NAMESPACE_URL = Uint8Array.of(
  0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8,
);

export function nameBasedUuid(...parts: readonly (string | null | undefined)[]): Uuid {
  const name = utf8(parts.map((part) => part ?? 'null').join('.'));
  const bytes = new Uint8Array(16 + name.length);
  bytes.set(NAMESPACE_URL);
  bytes.set(name, 16);
  return nameUuidFromBytes(bytes);
}

/** The run id itself when it is a UUID, otherwise a UUID derived from namespace, job name and run id. */
export function runUuid(namespace: string, runId: string, jobName: string): Uuid {
  try {
    return parseUuid(runId);
  } catch {
    return nameBasedUuid(namespace, jobName, runId);
  }
}

/** Empty or made of characters up to U+0020 only. */
export function isBlank(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x20) return false;
  return true;
}
