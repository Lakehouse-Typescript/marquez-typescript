import type { Context } from '../api/context.ts';
import { json, readText } from '../api/context.ts';
import type { Method, Route } from '../http/router.ts';
import { HttpError, JsonMappingError } from '../util/errors.ts';
import { isJsonObject } from '../util/json.ts';
import type { Json } from '../util/json.ts';
import { isBlank } from '../util/uuid.ts';
import { executeGraphql, introspectionQuery } from './execute.ts';
import type { GraphqlRequest } from './execute.ts';
import { PLAYGROUND } from './playground.ts';

const MAX_BATCH = 100;

function toRequest(value: Json): GraphqlRequest {
  const { query, variables = null, operationName = null } = isJsonObject(value) ? value : {};
  if (typeof query !== 'string' || isBlank(query)) throw new HttpError(400, "A GraphQL request needs a 'query'");
  if (variables !== null && !isJsonObject(variables)) throw new HttpError(400, "'variables' must be an object");
  if (operationName !== null && typeof operationName !== 'string') throw new HttpError(400, "'operationName' must be a string");
  return { query, variables, operationName: operationName || null };
}

function parseRequest(text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch (error) {
    throw new JsonMappingError((error as Error).message);
  }
}

async function readRequest({ request, url }: Context): Promise<GraphqlRequest | GraphqlRequest[]> {
  const params = url.searchParams;
  if (request.method === 'GET' || request.method === 'HEAD') {
    const variables = params.get('variables');
    return toRequest({
      query: params.get('query'),
      variables: variables ? parseRequest(variables) : null,
      operationName: params.get('operationName'),
    });
  }
  const text = await readText(request);
  if (/^application\/graphql\s*(;|$)/i.test(request.headers.get('Content-Type') ?? '')) return toRequest({ query: text });
  const body = isBlank(text) ? null : parseRequest(text);
  if (!Array.isArray(body)) return toRequest(body);
  if (body.length > MAX_BATCH) throw new HttpError(400, `A batch can have ${MAX_BATCH} requests at most`);
  return body.map(toRequest);
}

const run = (context: Context, request: GraphqlRequest): Promise<object> =>
  executeGraphql(context.db, request, (error) => context.logger.error('Error in a GraphQL query', error));

async function answer(context: Context): Promise<Response> {
  const request = await readRequest(context);
  return json(await (Array.isArray(request) ? Promise.all(request.map((one) => run(context, one))) : run(context, request)));
}

const on = (method: Method, path: string, handle: (context: Context) => Promise<Response>): Route<Context> => ({ method, path, handle });

export const GRAPHQL_ROUTES: readonly Route<Context>[] = [
  on('GET', '/api/v1-beta/graphql', answer),
  on('POST', '/api/v1-beta/graphql', answer),
  on('GET', '/api/v1/schema.json', async (context) => json(await run(context, { query: introspectionQuery() }))),
  on('GET', '/graphql-playground', async () => new Response(PLAYGROUND, { headers: { 'Content-Type': 'text/html;charset=utf-8' } })),
];
