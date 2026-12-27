import { MarquezError } from './client/error.ts';

export { MarquezError, type MarquezErrorCode, type MarquezErrorDetails } from './client/error.ts';
export { PendingMigrationsError } from './db/migrate.ts';

/** Match MarquezError and optionally narrow its code. */
export function isMarquezError<Code extends MarquezError['code']>(
  error: unknown, code: Code, ...others: Code[]
): error is MarquezError & { readonly code: Code };
export function isMarquezError(
  error: unknown, ...codes: MarquezError['code'][]
): error is MarquezError;
export function isMarquezError(
  error: unknown, ...codes: MarquezError['code'][]
): error is MarquezError {
  return error instanceof MarquezError &&
    (codes.length === 0 || codes.includes(error.code));
}
