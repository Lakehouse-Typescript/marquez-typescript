export type MarquezErrorCode =
  /** The request has a value that is not valid (400, 422). */
  | 'INVALID_REQUEST'
  /** The credentials are missing or not accepted (401, 403). */
  | 'UNAUTHORIZED'
  /** What the request names does not exist (404). */
  | 'NOT_FOUND'
  /** The server or a service behind it is not available (502, 503, 504). */
  | 'UNAVAILABLE'
  /** The server failed to answer, or its answer is not one of Marquez. */
  | 'SERVER_ERROR'
  /** A GraphQL query has errors. */
  | 'GRAPHQL_ERROR'
  /** The server could not be reached. */
  | 'NETWORK_ERROR'
  /** The answer took too long. */
  | 'TIMEOUT';

const CODES: Readonly<Record<number, MarquezErrorCode>> = {
  400: 'INVALID_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'UNAUTHORIZED',
  404: 'NOT_FOUND',
  422: 'INVALID_REQUEST',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'UNAVAILABLE',
};

/** Not every answer of a proxy is JSON. */
function parseProblem(text: string): { readonly message?: unknown; readonly errors?: unknown } {
  try {
    return (JSON.parse(text) as object | null) ?? {};
  } catch {
    return {};
  }
}

export interface MarquezErrorDetails {
  readonly status?: number | undefined;
  readonly errors?: readonly string[] | undefined;
  readonly cause?: unknown;
}

/** A request that did not work. Look at `code` to find out why. */
export class MarquezError extends Error {
  override name = 'MarquezError';
  readonly code: MarquezErrorCode;
  /** The HTTP status, when there was an answer. */
  readonly status: number | undefined;
  /** Every problem that the server found. */
  readonly errors: readonly string[];

  constructor(code: MarquezErrorCode, message: string, { status, errors = [message], cause }: MarquezErrorDetails = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    this.status = status;
    this.errors = errors;
  }

  /** Reads what the server says about a problem. */
  static of(status: number, text: string): MarquezError {
    const body = parseProblem(text);
    const errors = Array.isArray(body.errors) ? body.errors.map(String) : undefined;
    const message = errors?.join('; ') ?? (typeof body.message === 'string' ? body.message : `The server answered with HTTP ${status}`);
    return new MarquezError(CODES[status] ?? (status < 500 ? 'INVALID_REQUEST' : 'SERVER_ERROR'), message, { status, errors });
  }
}
