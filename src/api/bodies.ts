import type { JsonReader } from '../http/body.ts';
import type { Field } from '../model.ts';
import type { DatasetMeta, JobMeta, RunMeta } from '../store/meta.ts';
import { JsonMappingError } from '../util/errors.ts';
import { isNamespaceName, uniqueDatasetIds } from '../util/names.ts';
import { isUri } from '../util/uri.ts';
import type { DatasetId } from '../util/names.ts';

export interface NamespaceMeta {
  readonly ownerName: string;
  readonly description: string | null;
}

export interface SourceMeta {
  readonly type: string;
  readonly connectionUrl: string;
  readonly description: string | null;
}

export const readNamespaceMeta = (body: JsonReader): NamespaceMeta => ({
  ownerName: body.name('ownerName'),
  description: body.optionalText('description'),
});

export function readSourceMeta(body: JsonReader): SourceMeta {
  const type = body.name('type');
  const connectionUrl = body.name('connectionUrl');
  if (!isUri(connectionUrl)) throw new JsonMappingError(`'connectionUrl' must be a URI, not '${connectionUrl}'`);
  return { type, connectionUrl, description: body.optionalText('description') };
}

const readField = (field: JsonReader): Field => ({
  name: field.name('name'),
  type: field.optionalText('type'),
  tags: field.names('tags'),
  description: field.optionalText('description'),
});

export function readDatasetMeta(body: JsonReader): DatasetMeta {
  const type = body.choice('type', ['DB_TABLE', 'STREAM']);
  const schemaLocation = type === 'STREAM' ? body.optionalUrl('schemaLocation') : null;
  if (type === 'STREAM' && schemaLocation === null) throw new JsonMappingError("'schemaLocation' must not be null");
  return {
    type,
    physicalName: body.name('physicalName'),
    sourceName: body.name('sourceName'),
    fields: body.objects('fields', readField),
    tags: body.names('tags'),
    description: body.optionalText('description'),
    runId: body.optionalUuid('runId'),
    schemaLocation,
  };
}

function readDatasetId(id: JsonReader): DatasetId {
  const namespace = id.name('namespace');
  if (!isNamespaceName(namespace)) throw new JsonMappingError(`'${namespace}' is not a valid name of a namespace`);
  return { namespace, name: id.name('name') };
}

export const readJobMeta = (body: JsonReader): JobMeta => ({
  type: body.choice('type', ['BATCH', 'STREAM', 'SERVICE']),
  inputs: uniqueDatasetIds(body.requiredObjects('inputs', readDatasetId)),
  outputs: uniqueDatasetIds(body.requiredObjects('outputs', readDatasetId)),
  location: body.optionalUrl('location'),
  description: body.optionalText('description'),
  runId: body.optionalUuid('runId'),
});

export const readRunMeta = (body: JsonReader): RunMeta => ({
  id: body.optionalUuid('id'),
  nominalStartTime: body.optionalInstant('nominalStartTime'),
  nominalEndTime: body.optionalInstant('nominalEndTime'),
  args: body.textMap('args'),
});
