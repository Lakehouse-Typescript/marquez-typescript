import { InvalidArgumentError } from './errors.ts';
import { sha256Hex, utf8 } from './hash.ts';
import { isBlank, nameUuidFromBytes, runUuid } from './uuid.ts';
import type { Uuid } from './uuid.ts';

const NAMESPACE = /^[a-zA-Z:;=/0-9_\-.@+]{1,1024}$/;

export const DEFAULT_NAMESPACE = 'default';
export const ANONYMOUS_OWNER = 'anonymous';

export function isNamespaceName(value: string): boolean {
  return NAMESPACE.test(value);
}

export function namespaceName(value: string): string {
  if (!NAMESPACE.test(value)) {
    throw new InvalidArgumentError(
      `namespace '${value}' must contain only letters (a-z, A-Z), numbers (0-9), ` +
        'underscores (_), at (@), plus (+), dashes (-), colons (:), equals (=), semicolons (;), slashes (/) ' +
        'or dots (.) with a maximum length of 1024 characters.',
    );
  }
  return value;
}

/** Replaces every character that is not allowed in a stored namespace with an underscore. */
export function formatNamespaceName(namespace: string): string {
  return namespace.replace(/[^a-z:/A-Z0-9\-_.@+]/gu, '_');
}

/** Checks a dataset, job, field, source, tag or owner name. */
export function nonBlank(value: string): string {
  if (isBlank(value)) throw new InvalidArgumentError('value must not be blank');
  return value;
}

export interface DatasetId {
  readonly namespace: string;
  readonly name: string;
}

export interface JobId {
  readonly namespace: string;
  readonly name: string;
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNullable(a: string | null | undefined, b: string | null | undefined): number {
  if (a == null || b == null) return a == null ? (b == null ? 0 : -1) : 1;
  return compareText(a, b);
}

export function compareDatasetIds(a: DatasetId, b: DatasetId): number {
  return compareText(a.namespace, b.namespace) || compareText(a.name, b.name);
}

export function uniqueDatasetIds(ids: Iterable<DatasetId>): DatasetId[] {
  const seen = new Map<string, DatasetId>();
  for (const id of ids) {
    const key = `${id.namespace}\u0000${id.name}`;
    if (!seen.has(key)) seen.set(key, id);
  }
  return [...seen.values()];
}

const join = (...parts: readonly (string | null | undefined)[]): string =>
  parts.filter((part) => part != null).join(':');

const versionOf = (text: string): Uuid => nameUuidFromBytes(utf8(text));

/** The version of a job: it changes with its inputs, outputs and source location. */
export function jobVersionFor(job: JobId, inputs: Iterable<DatasetId>, outputs: Iterable<DatasetId>, location: string | null): Uuid {
  const list = (ids: Iterable<DatasetId>): string =>
    uniqueDatasetIds(ids)
      .sort(compareDatasetIds)
      .map((id) => `${id.namespace}:${id.name}`)
      .join(':');
  return versionOf(join(job.namespace, job.name, list(inputs), list(outputs), location));
}

export interface VersionedField {
  readonly name: string | null;
  readonly type?: string | null | undefined;
  readonly description?: string | null | undefined;
}

export interface DatasetVersionInput {
  readonly namespace: string;
  readonly name: string;
  readonly sourceName: string | null;
  readonly physicalName: string | null;
  readonly schemaLocation?: string | null;
  readonly lifecycleState?: string | null;
  readonly fields?: readonly VersionedField[] | null;
  readonly runId?: Uuid | null;
}

type FieldKey = readonly (string | null | undefined)[];

function withoutRepeats(sorted: readonly FieldKey[]): readonly FieldKey[] {
  return sorted.filter((field, i) => {
    const previous = sorted[i - 1];
    return !previous || field.some((part, j) => (part ?? null) !== (previous[j] ?? null));
  });
}

/** The version of a dataset: it changes with its source, fields, lifecycle state and the run that wrote it. */
export function datasetVersionFor(input: DatasetVersionInput): Uuid {
  const fields = (input.fields ?? [])
    .map((field) => [field.name, field.type?.toUpperCase(), field.description] as const)
    .sort((a, b) => compareNullable(a[0], b[0]) || compareNullable(a[1], b[1]) || compareNullable(a[2], b[2]));
  return versionOf(
    join(
      input.namespace,
      input.sourceName,
      input.name,
      input.physicalName,
      input.schemaLocation,
      withoutRepeats(fields).map((field) => join(...field)).join(':'),
      input.lifecycleState,
      input.runId,
    ),
  );
}

/** The version of a dataset schema: it depends on field names and types only. */
export function datasetSchemaVersionFor(namespace: string, dataset: string, fields: readonly VersionedField[] | null): Uuid {
  const sorted = (fields ?? [])
    .map((field) => [field.name, field.type] as const)
    .sort((a, b) => compareNullable(a[0], b[0]) || compareNullable(a[1], b[1]));
  return versionOf(join(namespace, dataset, withoutRepeats(sorted).map((field) => join(...field)).join(':')));
}

/** SHA-256 over `key=value` pairs joined by `#`. */
export function runArgsChecksum(args: Readonly<Record<string, string>>): string {
  return sha256Hex(utf8(Object.entries(args).map(([key, value]) => `${key}=${value}`).join('#')));
}

/** The part of a job name before the last dot: `dag.task` belongs to the parent job `dag`. */
export function parentJobName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? name : name.slice(0, dot);
}

export function parentRunUuid(namespace: string, jobName: string, runId: string): Uuid {
  return runUuid(namespace, runId, parentJobName(jobName));
}
