/** The caller sent a value that is not valid. Answered with HTTP 400. */
export class InvalidArgumentError extends Error {
  override name = 'InvalidArgumentError';
}

/** A JSON document could not be read as the expected type. Answered with HTTP 400. */
export class JsonMappingError extends InvalidArgumentError {
  override name = 'JsonMappingError';
}

/** One or more constraints are violated. Answered with HTTP 422 (body) or 400 (query parameters). */
export class ValidationError extends Error {
  override name = 'ValidationError';
  readonly errors: readonly string[];
  readonly status: number;

  constructor(errors: readonly string[], status = 422) {
    super(errors.join('; '));
    this.errors = errors;
    this.status = status;
  }
}

/** An error with a fixed HTTP status, such as 404 for a dataset that does not exist. */
export class HttpError extends Error {
  override name = 'HttpError';
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(status: number, message: string, headers: Readonly<Record<string, string>> = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export class NotFoundError extends HttpError {
  override name = 'NotFoundError';

  constructor(message: string) {
    super(404, message);
  }
}
