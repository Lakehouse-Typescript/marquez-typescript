export interface PageOptions {
  /** Items per page. Defaults to 100. Zero requests only metadata and yields no items. */
  readonly limit?: number | undefined;
  /** How many items to skip. The default is 0. */
  readonly offset?: number | undefined;
}

/** One page of a list. */
export interface ItemPage<Item> {
  readonly items: readonly Item[];
  /** The length of the whole list, for the lists that say it. */
  readonly totalCount: number | undefined;
}

/**
 * A list on the server. `await` it for one page, or loop over it for every item:
 *
 * ```ts
 * const { items, totalCount } = await marquez.listJobs('etl', { limit: 10 });
 * for await (const job of marquez.listJobs('etl')) console.log(job.name);
 * ```
 */
export class Listing<Item> implements PromiseLike<ItemPage<Item>>, AsyncIterable<Item> {
  private readonly load: (page: { limit: number; offset: number }) => Promise<ItemPage<Item>>;
  private readonly limit: number;
  private readonly offset: number;

  constructor(load: (page: { limit: number; offset: number }) => Promise<ItemPage<Item>>, { limit = 100, offset = 0 }: PageOptions) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('limit must be a non-negative safe integer');
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('offset must be a non-negative safe integer');
    this.load = load;
    this.limit = limit;
    this.offset = offset;
  }

  then<Result = ItemPage<Item>, Failure = never>(
    onResolved?: ((page: ItemPage<Item>) => Result | PromiseLike<Result>) | null,
    onRejected?: ((reason: unknown) => Failure | PromiseLike<Failure>) | null,
  ): Promise<Result | Failure> {
    return this.load({ limit: this.limit, offset: this.offset }).then(onResolved, onRejected);
  }

  /** Every item from the offset on. Pages are loaded one after the other, as the loop goes on. */
  async *[Symbol.asyncIterator](): AsyncGenerator<Item, void, undefined> {
    const { limit } = this;
    if (limit === 0) return;
    let offset = this.offset;
    for (;;) {
      const { items, totalCount } = await this.load({ limit, offset });
      yield* items;
      if (items.length === 0) return;
      offset += items.length;
      if (totalCount === undefined ? items.length < limit : offset >= totalCount) return;
      if (!Number.isSafeInteger(offset)) throw new RangeError('Next page offset exceeds the safe integer range');
    }
  }

  /** All items in an array. */
  async all(): Promise<Item[]> {
    const items: Item[] = [];
    for await (const item of this) items.push(item);
    return items;
  }
}
