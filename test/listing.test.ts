import { expect, it } from 'vitest';
import { Listing, MarquezClient } from '../src/client/index.ts';

it('checks page bounds and timer ranges before a request', () => {
  const client = new MarquezClient();
  for (const invalid of [-1, 0.25, NaN, Infinity, 2 ** 53]) {
    expect(() => client.listNamespaces({ limit: invalid })).toThrow(RangeError);
    expect(() => client.listNamespaces({ offset: invalid })).toThrow(RangeError);
    expect(() => client.with({ timeout: invalid })).toThrow(RangeError);
  }
  expect(() => client.with({ timeout: 2 ** 31 })).toThrow(RangeError);
  expect(() => client.with({ timeout: 0 })).not.toThrow();
});

it('advances by the actual page size, stops at the total and honors early return', async () => {
  const offsets: number[] = [];
  const listing = new Listing(async ({ offset }) => {
    offsets.push(offset);
    return { items: [offset], totalCount: 3 };
  }, { limit: 2 });
  expect(await listing.all()).toEqual([0, 1, 2]);
  expect(offsets).toEqual([0, 1, 2]);
  for await (const item of listing) {
    expect(item).toBe(0);
    break;
  }
  expect(offsets).toEqual([0, 1, 2, 0]);
});

it('preserves metadata-only requests and terminates on an empty page', async () => {
  const limits: number[] = [];
  const load = async ({ limit }: { limit: number }) => {
    limits.push(limit);
    return { items: [], totalCount: 2 };
  };
  const listing = new Listing(load, { limit: 0 });
  expect((await listing.page()).totalCount).toBe(2);
  expect(await listing.all()).toEqual([]);
  expect(await new Listing(load, { limit: 1 }).all()).toEqual([]);
  expect(limits).toEqual([0, 1]);
});

it('keeps the listing lazy across async boundaries until page or all is requested', async () => {
  const offsets: number[] = [];
  const listing = new Listing(async ({ offset }) => {
    offsets.push(offset);
    return { items: [offset], totalCount: 4 };
  }, { offset: 2, limit: 1 });
  expect(await Promise.resolve(listing)).toBe(listing);
  expect(offsets).toEqual([]);
  expect(await listing.page()).toEqual({ items: [2], totalCount: 4 });
  expect(await listing.all()).toEqual([2, 3]);
  expect(offsets).toEqual([2, 2, 3]);
});
