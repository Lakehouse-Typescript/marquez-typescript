import type { Queryable } from '../db/driver.ts';
import { integer } from '../http/query.ts';
import type { Route } from '../http/router.ts';
import {
  countDatasets, countDatasetVersions, datasetExists, datasetFieldExists, findDataset, findDatasetRow, findDatasetVersion,
  findDatasetWithColumnLineage, listDatasets, listDatasetVersions,
} from '../store/dataset-reader.ts';
import { hideDataset, putDataset } from '../store/meta.ts';
import { namespaceExists } from '../store/namespaces.ts';
import { text } from '../store/rows.ts';
import { runExists } from '../store/run-reader.ts';
import { sourceExists } from '../store/sources.ts';
import { tagDataset, tagField, untagDataset, untagField } from '../store/tags.ts';
import type { DatasetId } from '../util/names.ts';
import { now } from '../util/time.ts';
import { readDatasetMeta } from './bodies.ts';
import { ensure, found, readBody, route } from './context.ts';
import type { Context } from './context.ts';

export const PAGE = { limit: integer(100, 0), offset: integer(0, 0) };

export const noNamespace = (name: string): string => `Namespace '${name}' not found.`;

export const noDataset = (name: string): string => `Dataset '${name}' not found.`;

export const noRun = (id: string): string => `Run '${id}' not found.`;

export const noSource = (name: string): string => `Source '${name}' not found.`;

export const noField = (field: string, dataset: string): string => `Field '${field}' not found for dataset '${dataset}'.`;

export const ensureNamespaceExists = (db: Queryable, name: string): Promise<void> => ensure(namespaceExists(db, name), noNamespace(name));

async function ensureDatasetExists(db: Queryable, { namespace, name }: DatasetId): Promise<void> {
  await ensureNamespaceExists(db, namespace);
  await ensure(datasetExists(db, namespace, name), noDataset(name));
}

const DATASET = '/api/v1/namespaces/{namespace}/datasets/{dataset}';

export const datasets: Route<Context>[] = [
  route('GET', '/api/v1/namespaces/{namespace}/datasets', PAGE, async ({ db, params: { namespace }, query }) => {
    await ensureNamespaceExists(db, namespace);
    const [totalCount, page] = await Promise.all([
      countDatasets(db, namespace),
      listDatasets(db, namespace, query.limit, query.offset),
    ]);
    return { totalCount, datasets: page };
  }),
  route('GET', DATASET, {}, async ({ db, params: { namespace, dataset } }) => {
    await ensureNamespaceExists(db, namespace);
    return found(await findDatasetWithColumnLineage(db, namespace, dataset), noDataset(dataset));
  }),
  route('PUT', DATASET, {}, async ({ db, params: { namespace, dataset }, request }) => {
    const meta = await readBody(request, readDatasetMeta);
    await ensureNamespaceExists(db, namespace);
    if (meta.runId !== null) await ensure(runExists(db, meta.runId), noRun(meta.runId));
    await ensure(sourceExists(db, meta.sourceName), noSource(meta.sourceName));
    const saved = await putDataset(db, { namespace, name: dataset }, meta);
    return saved;
  }),
  route('DELETE', DATASET, {}, async ({ db, params: { namespace, dataset } }) => {
    await ensureNamespaceExists(db, namespace);
    const saved = found(await findDataset(db, namespace, dataset), noDataset(dataset));
    await ensure(hideDataset(db, { namespace, name: dataset }), noDataset(dataset));
    return saved;
  }),
  route(
    'GET', `${DATASET}/versions`, PAGE,
    async ({ db, params: { namespace, dataset }, query }) => {
      await ensureDatasetExists(db, { namespace, name: dataset });
      const [versions, totalCount] = await Promise.all([
        listDatasetVersions(db, namespace, dataset, query.limit, query.offset),
        countDatasetVersions(db, namespace, dataset),
      ]);
      return { versions, totalCount };
    },
  ),
  route('GET', `${DATASET}/versions/{version}`, {}, async ({ db, params: { namespace, dataset, version } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    return found(await findDatasetVersion(db, version), `Dataset version '${version}' not found.`);
  }),
  route('POST', `${DATASET}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await tagDataset(db, await uuidOfDataset(db, namespace, dataset), [tag], now());
    return findDataset(db, namespace, dataset);
  }),
  route('DELETE', `${DATASET}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await untagDataset(db, await uuidOfDataset(db, namespace, dataset), tag);
    return findDataset(db, namespace, dataset);
  }),
  route('POST', `${DATASET}/fields/{field}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, field, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await ensure(datasetFieldExists(db, namespace, dataset, field), noField(field, dataset));
    const uuid = await uuidOfDataset(db, namespace, dataset);
    await db.transaction((tx) => tagField(tx, uuid, field, tag.toUpperCase(), now()));
    return findDataset(db, namespace, dataset);
  }),
  route('DELETE', `${DATASET}/fields/{field}/tags/{tag}`, {}, async ({ db, params: { namespace, dataset, field, tag } }) => {
    await ensureDatasetExists(db, { namespace, name: dataset });
    await ensure(datasetFieldExists(db, namespace, dataset, field), noField(field, dataset));
    const uuid = await uuidOfDataset(db, namespace, dataset);
    await db.transaction((tx) => untagField(tx, uuid, field, tag.toUpperCase()));
    return findDataset(db, namespace, dataset);
  }),
];

async function uuidOfDataset(db: Queryable, namespace: string, name: string): Promise<string> {
  return text(found(await findDatasetRow(db, namespace, name), noDataset(name)), 'uuid');
}
