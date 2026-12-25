import { InvalidArgumentError } from './util/errors.ts';
import { nonBlank } from './util/names.ts';
import type { DatasetId, JobId } from './util/names.ts';
import { isUuid, parseUuid } from './util/uuid.ts';
import type { Uuid } from './util/uuid.ts';

export type NodeId =
  | { readonly type: 'dataset'; readonly namespace: string; readonly name: string; readonly version?: Uuid }
  | {
      readonly type: 'datasetField';
      readonly namespace: string;
      readonly name: string;
      readonly field: string;
      readonly version?: Uuid;
    }
  | { readonly type: 'job'; readonly namespace: string; readonly name: string; readonly version?: Uuid }
  | { readonly type: 'run'; readonly runId: Uuid };

const withVersion = (id: string, version: Uuid | null | undefined): string => (version == null ? id : `${id}#${version}`);

export const datasetNodeId = ({ namespace, name }: DatasetId, version?: Uuid | null): string =>
  withVersion(`dataset:${namespace}:${name}`, version);

export const datasetFieldNodeId = (id: { namespace: string; dataset: string; field: string }, version?: Uuid | null): string =>
  withVersion(`datasetField:${id.namespace}:${id.dataset}:${id.field}`, version);

export const jobNodeId = ({ namespace, name }: JobId, version?: Uuid | null): string =>
  withVersion(`job:${namespace}:${name}`, version);

/** Writes a node id as text, for example `dataset:my-namespace:my-table`. */
export function formatNodeId(id: NodeId): string {
  switch (id.type) {
    case 'dataset':
      return datasetNodeId(id, id.version);
    case 'datasetField':
      return datasetFieldNodeId({ namespace: id.namespace, dataset: id.name, field: id.field }, id.version);
    case 'job':
      return jobNodeId(id, id.version);
    case 'run':
      return `run:${id.runId}`;
  }
}

const PREFIX = /^(datasetField|dataset|job|run):([\s\S]*)$/;

/** The positions of the colons that can separate two names: not those of `scheme://` and `host:port`. */
function separators(text: string): number[] {
  return [...text.matchAll(/:(?!\/\/|\d)/g)].map((match) => match.index);
}

/** Splits text at `count` of the given positions, in every possible way. The earliest positions come first. */
function* splits(text: string, positions: readonly number[], count: number, from = 0): Generator<string[]> {
  if (count === 0) {
    yield [text.slice(from)];
    return;
  }
  for (const [index, position] of positions.entries()) {
    for (const rest of splits(text, positions.slice(index + 1), count - 1, position + 1)) {
      yield [text.slice(from, position), ...rest];
    }
  }
}

const MOST_READINGS: number = 200;

/**
 * Reads a node id such as `job:my-namespace:my-job` or `dataset:my-namespace:my-table#<version>`.
 *
 * Namespaces and names can have colons themselves. The first result is the usual reading, and the others follow
 * for ids like `dataset:arn:aws:glue:eu-west-1:table/db/orders`.
 */
export function parseNodeId(text: string): readonly [NodeId, ...NodeId[]] {
  const match = PREFIX.exec(text);
  if (!match) {
    throw new InvalidArgumentError(`node ID (${text}) must start with 'dataset', 'datasetField', 'job' or 'run'`);
  }
  const type = match[1] as NodeId['type'];
  let rest = match[2]!;
  if (type === 'run') return [{ type, runId: parseUuid(rest) }];

  const hash = rest.lastIndexOf('#');
  let version: { version?: Uuid } = {};
  if (hash !== -1 && rest.length - hash === 37 && isUuid(rest.slice(hash + 1))) {
    version = { version: parseUuid(rest.slice(hash + 1)) };
    rest = rest.slice(0, hash);
  }
  const count = type === 'datasetField' ? 2 : 1;
  const plain = rest.split(':');
  const positions = separators(rest);
  const readings: string[][] = plain.length === count + 1 ? [plain] : [];
  if (readings.length === 0) {
    for (const reading of splits(rest, positions, count)) {
      if (reading.every((part) => part.trim() !== '')) readings.push(reading);
      if (readings.length === MOST_READINGS) break;
    }
  }
  const ids = readings.map(([namespace, name, field]): NodeId => {
    const id = { namespace: nonBlank(namespace!), name: nonBlank(name!), ...version };
    return type === 'datasetField' ? { type, ...id, field: nonBlank(field!) } : { type, ...id };
  });
  if (ids.length === 0) {
    throw new InvalidArgumentError(`Expected NodeId of type ${type} with ${count + 2} parts. Got: ${text}`);
  }
  return ids as [NodeId, ...NodeId[]];
}
