import { sqlState } from './driver.ts';
import type { Database, Queryable } from './driver.ts';

const CONFLICTS = new Set(['40P01', '40001', '23505']);
const MAX_ATTEMPTS = 5;

/** Runs a transaction again when another writer got in its way. */
export async function transactionWithRetry<T>(db: Database, work: (tx: Queryable) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(work);
    } catch (error) {
      if (attempt === MAX_ATTEMPTS || !CONFLICTS.has(sqlState(error) ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
    }
  }
}
