import type { LineageBatchResult } from '../client/event.ts';
import { sqlState } from '../db/driver.ts';
import { readEvent } from '../openlineage/event.ts';
import type { OpenLineageEvent } from '../openlineage/event.ts';
import { ingest } from '../openlineage/ingest.ts';
import { InvalidArgumentError, JsonMappingError, ValidationError } from '../util/errors.ts';
import type { Json } from '../util/json.ts';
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

/** Process related events in order so later events can use the state written by earlier ones. */
export async function receiveBatch(
  context: Pick<Context, 'db' | 'metrics' | 'search' | 'logger' | 'settings'>,
  body: Json,
): Promise<LineageBatchResult> {
  if (body === null) throw new ValidationError(['The request body must not be null']);
  if (!Array.isArray(body)) throw new JsonMappingError('Expected an array of OpenLineage events');
  const failures: { index: number; reason: string; retriable: boolean }[] = [];
  for (const [index, item] of body.entries()) {
    try {
      await receive(context, readEvent(item, context.settings.strictRunEvents));
    } catch (error) {
      if (error instanceof ValidationError || error instanceof InvalidArgumentError) {
        failures.push({ index, reason: error.message, retriable: false });
      } else if (sqlState(error)?.startsWith('22')) {
        failures.push({ index, reason: 'Invalid event data', retriable: false });
      } else {
        context.logger.error(`Error processing OpenLineage batch event ${index}`, error);
        failures.push({ index, reason: 'Server error', retriable: true });
      }
    }
  }
  const received = body.length;
  const failed = failures.length;
  const retriable = failures.filter((failure) => failure.retriable).length;
  return {
    status: failed === 0 ? 'success' : 'partial_success',
    summary: { received, successful: received - failed, failed, retriable, non_retriable: failed - retriable },
    failed_events: failures,
  };
}
