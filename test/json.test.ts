import { expect, it } from 'vitest';

import { JsonMappingError } from '../src/util/errors.ts';
import { parseJson, parseSentJson, stringifyJson } from '../src/util/json.ts';

const again = (text: string): string => stringifyJson(parseJson(text));

it('keeps numbers as they are', () => {
  for (const text of ['0', '-1', '12345678901234567890', '1.5', '-0.25', '123456789012345678901234567890']) expect(again(text)).toBe(text);
  expect(again('[1.0, 1e3, 1E-7, 100000000.0]')).toBe('[1.0,1000.0,1.0E-7,1.0E8]');
});

it('reads what JSON.parse reads', () => {
  const values = [{ a: [1, 'x', null, true, false, {}, []], 'k"\\\n': '\u2028é😀\u0001' }, '', [], [[[]]], ' '];
  for (const value of values) {
    expect(parseJson(JSON.stringify(value, null, 2))).toEqual(value);
    expect(JSON.parse(stringifyJson(value))).toEqual(value);
  }
  expect(parseJson(String.raw`"\u00e9\ud83d\ude00\/\b\f\t"`)).toBe('é😀/\b\f\t');
});

it('keeps keys that objects treat in a special way', () => {
  expect(again('{"__proto__":{"a":1},"constructor":2}')).toBe('{"__proto__":{"a":1},"constructor":2}');
  expect(({} as Record<string, unknown>)['a']).toBeUndefined();
});

it.each(['', '{', '[1,]', '{"a":1,}', '01', '1.', '.5', '+1', '"a', '"\n"', 'nul', '{"a" 1}', '1 2', "'a'", '"\\x"', 'NaN'])('does not read %j', (text) => {
  expect(() => parseJson(text)).toThrow();
  expect(() => JSON.parse(text)).toThrow();
});

it('reads what was sent up to a depth of 1,000', () => {
  const nested = (depth: number, inner = '') => '['.repeat(depth) + inner + ']'.repeat(depth);
  expect(stringifyJson(parseSentJson(nested(1000)))).toBe(nested(1000));
  for (const text of [nested(1001), nested(1_000_000), nested(1001, '1.0'), nested(1_000_000, '1.0')]) {
    expect(() => parseSentJson(text)).toThrow(JsonMappingError);
  }
});
