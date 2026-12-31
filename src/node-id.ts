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

function* fieldSplits(text: string, datasetStarts: readonly number[], fieldStarts: readonly number[]): Generator<string[]> {
  for (const first of datasetStarts) {
    for (const second of fieldStarts) {
      if (first < second) {
        yield [text.slice(0, first), text.slice(first + 1, second), text.slice(second + 1)];
      }
    }
  }
}

/** Keep the usual readings first. A colon before a digit can mark a port or start a name. */
function* splits(text: string, count: 1 | 2): Generator<string[]> {
  const usual: number[] = [];
  const numeric: number[] = [];
  for (const match of text.matchAll(/:(?!\/\/)(\d)?/g)) {
    const positions = match[1] ? numeric : usual;
    positions.push(match.index);
  }
  // Try the rightmost numeric separator first to keep host:port together in the namespace.
  numeric.reverse();
  if (count === 1) {
    for (const at of [...usual, ...numeric]) {
      yield [text.slice(0, at), text.slice(at + 1)];
    }
    return;
  }
  yield* fieldSplits(text, usual, usual);
  yield* fieldSplits(text, usual, numeric);
  yield* fieldSplits(text, numeric, usual);
  yield* fieldSplits(text, numeric, numeric);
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
  if (type === 'run') {
    return [{ type, runId: parseUuid(rest) }];
  }

  const hash = rest.lastIndexOf('#');
  let version: { version?: Uuid } = {};
  if (hash !== -1 && rest.length - hash === 37 && isUuid(rest.slice(hash + 1))) {
    version = { version: parseUuid(rest.slice(hash + 1)) };
    rest = rest.slice(0, hash);
  }
  const count = type === 'datasetField' ? 2 : 1;
  const plain = rest.split(':');
  const readings: string[][] = plain.length === count + 1 ? [plain] : [];
  if (readings.length === 0) {
    for (const reading of splits(rest, count)) {
      if (reading.every((part) => part.trim() !== '')) {
        readings.push(reading);
      }
      if (readings.length === MOST_READINGS) {
        break;
      }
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
