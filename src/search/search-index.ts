import type { RunEvent } from '../openlineage/event.ts';

/** The documents that match a text, and the texts that matched in each of them. */
export interface SearchHits {
  readonly hits: readonly Readonly<Record<string, unknown>>[];
  readonly highlights: readonly Readonly<Record<string, readonly string[]>>[];
}

/** Finds jobs and datasets by everything that events say about them, such as their fields and their SQL. */
export interface SearchIndex {
  /** Adds the job and the datasets of an event, or replaces what is known of them. */
  index(event: RunEvent): Promise<void>;
  searchJobs(query: string): Promise<SearchHits>;
  searchDatasets(query: string): Promise<SearchHits>;
}
