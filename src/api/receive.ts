import type { OpenLineageEvent } from '../openlineage/event.ts';
import { ingest } from '../openlineage/ingest.ts';
import type { Context } from './context.ts';

/** Stores an event, applies it and makes it searchable. */
export async function receive({ db, metrics, search, logger }: Pick<Context, 'db' | 'metrics' | 'search' | 'logger'>, event: OpenLineageEvent): Promise<void> {
  const type = event.kind;
  try {
    await ingest(db, event);
  } catch (error) {
    metrics.events.add({ type, result: 'failed' });
    throw error;
  }
  metrics.events.add({ type, result: 'stored' });
  if (!search || event.kind !== 'run') return;
  try {
    await search.index(event.event);
  } catch (error) {
    logger.error('Failed to add an event to the search index', error);
  }
}
