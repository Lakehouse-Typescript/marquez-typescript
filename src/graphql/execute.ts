import {
  buildSchema, defaultFieldResolver, execute, getIntrospectionQuery, GraphQLError, isObjectType, isUnionType, parse, validate,
} from 'graphql';
import type { ExecutionResult, GraphQLField, GraphQLFieldResolver, GraphQLSchema } from 'graphql';
import type { Queryable, Row } from '../db/driver.ts';
import { instantFromPostgres } from '../util/time.ts';
import { Loaders, TimeoutError } from './loader.ts';
import { RESOLVERS } from './resolvers.ts';
import type { LineageEntry } from './resolvers.ts';
import { SCHEMA } from './schema.ts';

/** What a client sends. */
export interface GraphqlRequest {
  readonly query: string;
  readonly variables?: Readonly<Record<string, unknown>> | null | undefined;
  readonly operationName?: string | null | undefined;
}

export interface GraphqlResult {
  readonly errors?: readonly object[];
  readonly data: object | null;
}

const TIMEOUT = 30_000;

/** `2024-01-02 03:04:05.12` in UTC, with at least one fraction digit. */
function toDateTime(value: string): string {
  const [seconds, fraction = ''] = instantFromPostgres(value).slice(0, -1).replace('T', ' ').split('.');
  return `${seconds}.${fraction.replace(/0+$/, '') || '0'}`;
}

/** Reads the field `createdAt` from the column `created_at`. */
function readColumn({ name, type }: GraphQLField<unknown, unknown>): (row: Row) => string | null {
  const column = name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  const isTime = String(type) === 'DateTime';
  return (row) => {
    const value = row[column] ?? null;
    return isTime && value !== null ? toDateTime(value) : value;
  };
}

function buildExecutableSchema(): GraphQLSchema {
  const schema = buildSchema(SCHEMA);
  for (const type of Object.values(schema.getTypeMap())) {
    if (isUnionType(type)) type.resolveType = (entry) => ((entry as LineageEntry).type === 'JOB' ? 'JobLineageEntry' : 'DatasetLineageEntry');
    const resolvers = RESOLVERS[type.name];
    if (!isObjectType(type) || !resolvers) continue;
    for (const field of Object.values(type.getFields())) {
      field.resolve = (resolvers[field.name] ?? readColumn(field)) as GraphQLFieldResolver<unknown, unknown>;
    }
  }
  return schema;
}

let schema: GraphQLSchema | undefined;

const withClass = (error: GraphQLError, classification: string): object => ({
  message: error.message,
  locations: error.locations ?? [],
  extensions: { classification },
});

/** Runs a query. `onError` gets errors that are not the fault of the client. */
export async function executeGraphql(
  db: Queryable,
  request: GraphqlRequest,
  onError: (error: unknown) => void,
): Promise<GraphqlResult> {
  schema ??= buildExecutableSchema();
  let document;
  try {
    document = parse(request.query, { maxTokens: 15_000 });
  } catch (error) {
    if (error instanceof GraphQLError) return { errors: [withClass(error, 'InvalidSyntax')], data: null };
    throw error;
  }
  const problems = validate(schema, document);
  if (problems.length > 0) return { errors: problems.map((error) => withClass(error, 'ValidationError')), data: null };
  const result = (await execute({
    schema,
    document,
    rootValue: {},
    contextValue: new Loaders(db, TIMEOUT),
    variableValues: request.variables,
    operationName: request.operationName,
    fieldResolver: defaultFieldResolver,
  })) as ExecutionResult;
  const data = result.data ?? null;
  if (!result.errors) return { data };
  return { errors: result.errors.map((error) => toResponseError(error, onError)), data };
}

function toResponseError(error: GraphQLError, onError: (error: unknown) => void): object {
  const { originalError, path } = error;
  // Without a path the query did not start, for example because a variable has no value.
  if (!originalError || !path) return withClass(error, 'ValidationError');
  const isTimeout = originalError instanceof TimeoutError;
  if (!isTimeout) onError(originalError);
  return {
    message: isTimeout ? originalError.message : 'Internal Server Error(s) while executing query',
    locations: error.locations ?? [],
    path,
  };
}

/** The query that asks for the schema itself. */
export const introspectionQuery = (): string => getIntrospectionQuery();
