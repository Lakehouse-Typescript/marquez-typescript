import assert from 'node:assert/strict';
import { test } from 'vitest';
import { MarquezError, isMarquezError } from '../src/error-catalog.ts';
import { isMarquezError as fromRoot } from '../src/index.ts';

test('MarquezError matches by class and code', () => {
  assert.equal(fromRoot, isMarquezError);
  const error: unknown = new MarquezError('NOT_FOUND', 'Unknown job');
  assert.equal(isMarquezError(error, 'INVALID_REQUEST'), false);
  assert.equal(isMarquezError(error, 'INVALID_REQUEST', 'NOT_FOUND'), true);
  assert.ok(isMarquezError(error, 'NOT_FOUND'));
  const actual: 'NOT_FOUND' = error.code;
  assert.equal(actual, 'NOT_FOUND');
  assert.ok(isMarquezError(error));
  assert.equal(isMarquezError({ code: 'NOT_FOUND' }), false);
  assert.equal(isMarquezError(null), false);
});
