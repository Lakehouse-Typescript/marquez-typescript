export interface PageOptions {
  /** How many items a page has at most. The default is 100. */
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
    const limit = Math.max(1, this.limit);
    for (let offset = this.offset; ; offset += limit) {
      const { items } = await this.load({ limit, offset });
      yield* items;
      if (items.length < limit) return;
    }
  }

  /** All items in an array. */
  async all(): Promise<Item[]> {
    const items: Item[] = [];
    for await (const item of this) items.push(item);
    return items;
  }
}
