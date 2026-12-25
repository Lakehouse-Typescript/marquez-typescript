import type { Route } from '../http/router.ts';
import { requiredText } from '../http/query.ts';
import type { SearchHits, SearchIndex } from '../search/search-index.ts';
import { HttpError } from '../util/errors.ts';
import { route } from './context.ts';
import type { Context } from './context.ts';

const searchRoute = (kind: 'jobs' | 'datasets', find: (index: SearchIndex, query: string) => Promise<SearchHits>): Route<Context> =>
  route('GET', `/api/v2beta/search/${kind}`, { q: requiredText }, async ({ search, query, logger }) => {
    if (!search) throw new HttpError(503, 'The search index is not configured');
    try {
      return await find(search, query.q);
    } catch (error) {
      logger.error(`Failed to search ${kind}`, error);
      throw new HttpError(503, 'The search index does not answer as expected');
    }
  });

/** The routes of the REST API, version 2 beta. */
export const V2BETA_ROUTES: readonly Route<Context>[] = [
  searchRoute('jobs', (index, query) => index.searchJobs(query)),
  searchRoute('datasets', (index, query) => index.searchDatasets(query)),
];
