import type { DatasetId, JobId } from './util/names.ts';
import type { Instant } from './util/time.ts';
import type { Uuid } from './util/uuid.ts';

export type { DatasetId, Instant, JobId, Uuid };

/** Facets by name. A facet is any JSON value; most of them are objects. */
export type Facets = Record<string, unknown>;

export type DatasetType = 'DB_TABLE' | 'STREAM';
export type JobType = 'BATCH' | 'STREAM' | 'SERVICE';
export type RunState = 'NEW' | 'RUNNING' | 'COMPLETED' | 'ABORTED' | 'FAILED' | 'OTHER';

export interface Namespace {
  readonly name: string;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly ownerName: string;
  readonly description: string | null;
  readonly isHidden: boolean;
}

export interface Source {
  readonly type: string;
  readonly name: string;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly connectionUrl: string | null;
  readonly description: string | null;
}

export interface Tag {
  readonly name: string;
  readonly description: string | null;
}

export interface Field {
  readonly name: string;
  readonly type: string | null;
  readonly tags: readonly string[];
  readonly description: string | null;
}

export interface ColumnLineageInputField {
  readonly namespace: string;
  readonly dataset: string;
  readonly field: string;
  readonly transformationDescription: string | null;
  readonly transformationType: string | null;
}

export interface ColumnLineage {
  /** The name of the output field. */
  readonly name: string;
  readonly inputFields: readonly ColumnLineageInputField[];
  /** @deprecated Look at the input fields: several jobs can write to one dataset. */
  readonly transformationDescription: string | null;
  /** @deprecated Look at the input fields: several jobs can write to one dataset. */
  readonly transformationType: string | null;
}

export interface Dataset {
  readonly id: DatasetId;
  readonly type: DatasetType;
  readonly name: string;
  readonly physicalName: string;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly namespace: string;
  readonly sourceName: string;
  readonly fields: readonly Field[];
  readonly tags: readonly string[];
  readonly lastModifiedAt: Instant | null;
  readonly lastLifecycleState: string | null;
  readonly description: string | null;
  readonly currentVersion: Uuid | null;
  readonly columnLineage: readonly ColumnLineage[] | null;
  readonly facets: Facets;
  /** Only for datasets of type `STREAM`. */
  readonly schemaLocation?: string | null;
  readonly deleted: boolean;
}

export interface DatasetVersionId extends DatasetId {
  readonly version: Uuid;
}

export interface JobVersionId extends JobId {
  readonly version: Uuid;
}

export interface RunDatasetVersion {
  readonly datasetVersionId: DatasetVersionId;
  readonly facets: Facets;
}

export interface Run {
  readonly id: Uuid;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly nominalStartTime: Instant | null;
  readonly nominalEndTime: Instant | null;
  readonly state: RunState;
  readonly startedAt: Instant | null;
  readonly endedAt: Instant | null;
  readonly durationMs: number | null;
  readonly args: Readonly<Record<string, string>>;
  readonly jobVersion: JobVersionId | null;
  readonly inputDatasetVersions: readonly RunDatasetVersion[];
  readonly outputDatasetVersions: readonly RunDatasetVersion[];
  readonly facets: Facets;
}

export interface DatasetVersion {
  readonly id: DatasetId;
  readonly type: DatasetType;
  readonly name: string;
  readonly physicalName: string;
  readonly createdAt: Instant;
  readonly version: Uuid;
  readonly namespace: string;
  readonly sourceName: string;
  readonly fields: readonly Field[];
  readonly tags: readonly string[];
  readonly lifecycleState: string | null;
  readonly description: string | null;
  readonly currentSchemaVersion: Uuid | null;
  readonly createdByRun: Run | null;
  readonly facets: Facets;
  /** Only for datasets of type `STREAM`. */
  readonly schemaLocation?: string | null;
}

export interface Job {
  readonly id: JobId;
  readonly type: JobType;
  readonly name: string;
  /** The name without the name of the parent job. */
  readonly simpleName: string;
  readonly parentJobName: string | null;
  readonly parentJobUuid: Uuid | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly namespace: string;
  readonly inputs: readonly DatasetId[];
  readonly outputs: readonly DatasetId[];
  readonly location: string | null;
  readonly description: string | null;
  readonly latestRun: Run | null;
  readonly latestRuns: readonly Run[] | null;
  readonly facets: Facets;
  readonly currentVersion: Uuid | null;
  readonly labels: readonly string[];
  readonly tags: readonly string[];
}

export interface JobVersion {
  readonly id: JobVersionId;
  readonly name: string;
  readonly createdAt: Instant;
  readonly version: Uuid;
  readonly namespace: string;
  readonly location: string | null;
  readonly inputs: readonly DatasetId[];
  readonly outputs: readonly DatasetId[];
  readonly latestRun: Run | null;
}

export interface Edge {
  /** The id of the node where the edge starts. */
  readonly origin: string;
  /** The id of the node where the edge ends. */
  readonly destination: string;
}

export interface DatasetNodeData {
  readonly id: DatasetId;
  readonly type: DatasetType;
  readonly name: string;
  readonly physicalName: string;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly namespace: string;
  readonly sourceName: string;
  readonly fields: readonly Field[];
  readonly tags: readonly string[];
  readonly lastModifiedAt: Instant | null;
  readonly description: string | null;
  readonly lastLifecycleState: string | null;
}

export interface JobNodeData {
  readonly id: JobId;
  readonly type: JobType;
  readonly name: string;
  readonly simpleName: string;
  readonly parentJobName: string | null;
  readonly parentJobUuid: Uuid | null;
  readonly currentRunUuid: Uuid | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly namespace: string;
  readonly inputs: readonly DatasetId[];
  readonly outputs: readonly DatasetId[];
  readonly location: string | null;
  readonly description: string | null;
  readonly latestRun: Run | null;
}

export interface ColumnNodeInputField {
  readonly namespace: string;
  readonly dataset: string;
  readonly datasetVersion: Uuid | null;
  readonly field: string;
  readonly transformationDescription: string | null;
  readonly transformationType: string | null;
}

export interface ColumnNodeData {
  readonly namespace: string;
  readonly dataset: string;
  readonly datasetVersion: Uuid | null;
  readonly field: string;
  readonly fieldType: string | null;
  readonly transformationDescription: string | null;
  readonly transformationType: string | null;
  readonly inputFields: readonly ColumnNodeInputField[];
}

interface GraphNode<Type extends string, Data> {
  readonly id: string;
  readonly type: Type;
  readonly data: Data;
  readonly inEdges: readonly Edge[];
  readonly outEdges: readonly Edge[];
}

export type LineageNode = GraphNode<'DATASET', DatasetNodeData> | GraphNode<'JOB', JobNodeData>;
export type ColumnLineageNode = GraphNode<'DATASET_FIELD', ColumnNodeData>;

/** Datasets and the jobs that read and write them. */
export interface Lineage {
  readonly graph: readonly LineageNode[];
}

/** Dataset fields and the fields that they are made from. */
export interface ColumnLineageGraph {
  readonly graph: readonly ColumnLineageNode[];
}

export interface UpstreamRun {
  readonly job: { readonly namespace: string; readonly name: string; readonly version: Uuid | null };
  readonly run: { readonly id: Uuid; readonly start: Instant | null; readonly end: Instant | null; readonly status: RunState };
  readonly inputs: readonly {
    readonly namespace: string;
    readonly name: string;
    readonly version: Uuid;
    readonly producedByRunId: Uuid | null;
  }[];
}

export interface UpstreamRunLineage {
  readonly runs: readonly UpstreamRun[];
}

export interface RunFacets {
  readonly runId: Uuid;
  readonly facets: Facets;
}

export interface SearchResult {
  readonly type: 'DATASET' | 'JOB';
  readonly name: string;
  readonly updatedAt: Instant;
  readonly namespace: string;
  readonly nodeId: string;
}

/** The number of events of each type in an interval. */
export interface LineageMetric {
  readonly startInterval: Instant;
  readonly endInterval: Instant;
  readonly fail: number;
  readonly start: number;
  readonly complete: number;
  readonly abort: number;
}

/** The number of items that exist at the end of an interval. */
export interface IntervalMetric {
  readonly startInterval: Instant;
  readonly endInterval: Instant;
  readonly count: number;
}

/** One page of a list together with the length of the whole list. */
export type Page<Name extends string, Item> = { readonly totalCount: number } & { readonly [Key in Name]: readonly Item[] };
