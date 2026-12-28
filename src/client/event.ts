/** A moment as an ISO 8601 text or a `Date`. */
export type Timestamp = string | Date;

interface BaseEvent {
  readonly eventTime: Timestamp;
  /** The URI of the code that makes the event. */
  readonly producer: string;
  readonly schemaURL?: string | undefined;
}

interface EventEntity {
  readonly namespace: string;
  readonly name: string;
  readonly facets?: object | undefined;
}

export interface InputDataset extends EventEntity {
  readonly inputFacets?: object | undefined;
}

export interface OutputDataset extends EventEntity {
  readonly outputFacets?: object | undefined;
}

/** What happened to a run of a job. */
export interface RunEvent extends BaseEvent {
  readonly eventType?: 'START' | 'RUNNING' | 'COMPLETE' | 'ABORT' | 'FAIL' | 'OTHER' | undefined;
  readonly run: { readonly runId: string; readonly facets?: object | undefined };
  readonly job: EventEntity;
  readonly inputs?: readonly InputDataset[] | undefined;
  readonly outputs?: readonly OutputDataset[] | undefined;
}

/** What is known of a job apart from its runs. */
export interface JobEvent extends BaseEvent {
  readonly job: EventEntity;
  readonly run?: undefined;
  readonly inputs?: readonly InputDataset[] | undefined;
  readonly outputs?: readonly OutputDataset[] | undefined;
}

/** What is known of a dataset apart from the runs that use it. */
export interface DatasetEvent extends BaseEvent {
  readonly dataset: EventEntity;
  readonly job?: undefined;
  readonly run?: undefined;
}

/** An OpenLineage event. Events of the OpenLineage clients fit in here. */
export type LineageEvent = RunEvent | JobEvent | DatasetEvent;

/** The processing report for an OpenLineage batch. Failure indexes start at zero. */
export interface LineageBatchResult {
  readonly status: 'success' | 'partial_success';
  readonly summary: {
    readonly received: number;
    readonly successful: number;
    readonly failed: number;
    readonly retriable?: number;
    readonly non_retriable?: number;
  };
  readonly failed_events?: { index?: number; reason?: string; retriable?: boolean }[];
}
