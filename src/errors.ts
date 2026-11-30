export class ResilientFetchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A single attempt exceeded `timeoutMs`. */
export class FetchTimeoutError extends ResilientFetchError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.timeoutMs = timeoutMs;
  }
}

/** The caller's AbortSignal fired. */
export class FetchAbortedError extends ResilientFetchError {
  constructor(reason?: unknown) {
    super('Request was aborted by the caller', { cause: reason });
  }
}

/** The response had a non-2xx status and `throwOnHttpError` was enabled. The body is not consumed. */
export class HttpError extends ResilientFetchError {
  readonly response: Response;
  readonly status: number;
  constructor(response: Response) {
    super(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    this.response = response;
    this.status = response.status;
  }
}

/** Every allowed attempt failed with an error (network failure or timeout). */
export class RetryExhaustedError extends ResilientFetchError {
  readonly attempts: number;
  readonly lastError: unknown;
  constructor(attempts: number, lastError: unknown) {
    super(`Request failed after ${attempts} attempts`, { cause: lastError });
    this.attempts = attempts;
    this.lastError = lastError;
  }
}
