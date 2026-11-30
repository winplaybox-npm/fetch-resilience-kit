import { FetchAbortedError, FetchTimeoutError, HttpError, RetryExhaustedError } from './errors.js';
import { parseRetryAfter } from './retry-after.js';

export * from './errors.js';
export { parseRetryAfter } from './retry-after.js';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type Jitter = 'full' | 'equal' | 'none';

export interface AttemptContext {
  /** 1-based attempt number. */
  attempt: number;
  method: string;
  url: string;
  elapsedMs: number;
}

export interface OutcomeContext extends AttemptContext {
  response?: Response;
  error?: unknown;
}

export interface RetryDecisionContext extends OutcomeContext {
  /** Result of the built-in policy for this outcome. */
  defaultDecision: boolean;
}

export interface ResilientFetchHooks {
  onAttempt?: (ctx: AttemptContext) => void;
  onRetry?: (ctx: OutcomeContext & { delayMs: number }) => void;
  onSuccess?: (ctx: OutcomeContext & { response: Response }) => void;
  onFailure?: (ctx: OutcomeContext) => void;
}

export interface ResilientFetchOptions {
  /** fetch implementation; defaults to `globalThis.fetch`. */
  fetch?: FetchLike;
  /** Per-attempt timeout in ms. Disabled when omitted or 0. */
  timeoutMs?: number;
  /** Total attempts including the first one. Default 3. */
  maxAttempts?: number;
  /** Stop retrying when the next delay would exceed this total elapsed time. */
  maxElapsedMs?: number;
  /** Status codes considered retryable. Default 408, 425, 429, 500, 502, 503, 504. */
  retryOnStatus?: readonly number[];
  /** Retry network errors (fetch rejections). Default true. */
  retryOnNetworkError?: boolean;
  /** Retry per-attempt timeouts. Default true. */
  retryOnTimeout?: boolean;
  /** Methods retried by default. Default GET, HEAD, OPTIONS. */
  retryMethods?: readonly string[];
  /** Opt this request into retries even if its method is not in `retryMethods` (e.g. an idempotent PUT). */
  idempotent?: boolean;
  /** Honour Retry-After on 429/503 responses. Default true. */
  respectRetryAfter?: boolean;
  /** Upper bound for a Retry-After delay. Default 60000. */
  maxRetryAfterMs?: number;
  /** Base delay for exponential backoff. Default 250. */
  baseDelayMs?: number;
  /** Upper bound for a computed backoff delay. Default 10000. */
  maxDelayMs?: number;
  /** Jitter strategy applied to backoff delays. Default 'full'. */
  jitter?: Jitter;
  /** Custom backoff: returns the un-jittered delay in ms for a given attempt. */
  backoff?: (attempt: number) => number;
  /** Override the retry decision. Return `undefined` to keep the default decision. */
  shouldRetry?: (ctx: RetryDecisionContext) => boolean | undefined;
  /** Throw `HttpError` for final non-2xx responses instead of returning them. Default false. */
  throwOnHttpError?: boolean;
  hooks?: ResilientFetchHooks;
  /** Injectable for deterministic tests. */
  random?: () => number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ResilientRequestInit extends RequestInit {
  /** Per-request overrides merged over the factory defaults. */
  resilience?: ResilientFetchOptions;
}

export type ResilientFetch = (input: RequestInfo | URL, init?: ResilientRequestInit) => Promise<Response>;

const DEFAULT_RETRY_STATUS = [408, 425, 429, 500, 502, 503, 504] as const;
const DEFAULT_RETRY_METHODS = ['GET', 'HEAD', 'OPTIONS'] as const;

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FetchAbortedError(signal.reason));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new FetchAbortedError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function computeBackoff(attempt: number, opts: Pick<ResilientFetchOptions, 'baseDelayMs' | 'maxDelayMs' | 'jitter' | 'backoff' | 'random'> = {}): number {
  const base = opts.baseDelayMs ?? 250;
  const max = opts.maxDelayMs ?? 10_000;
  const raw = opts.backoff ? opts.backoff(attempt) : base * 2 ** (attempt - 1);
  const capped = Math.max(0, Math.min(max, raw));
  const random = opts.random ?? Math.random;
  switch (opts.jitter ?? 'full') {
    case 'none':
      return capped;
    case 'equal':
      return capped / 2 + random() * (capped / 2);
    case 'full':
    default:
      return random() * capped;
  }
}

function isReplayable(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  const body = init?.body;
  if (body != null) {
    return !(typeof ReadableStream !== 'undefined' && body instanceof ReadableStream);
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return !input.bodyUsed;
  }
  return true;
}

function safeCall<A>(fn: ((arg: A) => void) | undefined, arg: A): void {
  if (!fn) return;
  try {
    fn(arg);
  } catch {
    // hooks must never change the request outcome
  }
}

function describe(input: RequestInfo | URL, init: RequestInit | undefined): { method: string; url: string } {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const method = (init?.method ?? (isRequest ? (input as Request).method : 'GET')).toUpperCase();
  const url = isRequest ? (input as Request).url : String(input);
  return { method, url };
}

async function run(input: RequestInfo | URL, init: RequestInit | undefined, o: ResilientFetchOptions): Promise<Response> {
  const fetchImpl = o.fetch ?? (globalThis.fetch as FetchLike | undefined);
  if (!fetchImpl) throw new TypeError('No fetch implementation available; pass options.fetch');
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const maxAttempts = Math.max(1, Math.floor(o.maxAttempts ?? 3));
  const retryStatus = o.retryOnStatus ?? DEFAULT_RETRY_STATUS;
  const retryMethods = (o.retryMethods ?? DEFAULT_RETRY_METHODS).map((m) => m.toUpperCase());
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const callerSignal = init?.signal ?? (isRequest ? (input as Request).signal : undefined) ?? undefined;
  const { method, url } = describe(input, init);
  const methodAllowed = o.idempotent === true || retryMethods.includes(method);
  const replayable = isReplayable(input, init);
  const start = now();

  if (callerSignal?.aborted) throw new FetchAbortedError(callerSignal.reason);

  for (let attempt = 1; ; attempt++) {
    const base: AttemptContext = { attempt, method, url, elapsedMs: now() - start };
    safeCall(o.hooks?.onAttempt, base);

    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = (): void => controller.abort(callerSignal?.reason);
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer =
      o.timeoutMs && o.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new FetchTimeoutError(o.timeoutMs as number));
          }, o.timeoutMs)
        : undefined;

    let response: Response | undefined;
    let error: unknown;
    try {
      const attemptInput = isRequest && attempt < maxAttempts ? (input as Request).clone() : input;
      response = await fetchImpl(attemptInput, { ...init, signal: controller.signal });
    } catch (err) {
      if (callerSignal?.aborted) {
        const aborted = new FetchAbortedError(callerSignal.reason);
        safeCall(o.hooks?.onFailure, { ...base, elapsedMs: now() - start, error: aborted });
        throw aborted;
      }
      error = timedOut ? new FetchTimeoutError(o.timeoutMs as number) : err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }

    const outcome: OutcomeContext = { ...base, elapsedMs: now() - start, response, error };

    let defaultDecision: boolean;
    if (response) {
      defaultDecision = retryStatus.includes(response.status);
    } else if (error instanceof FetchTimeoutError) {
      defaultDecision = o.retryOnTimeout ?? true;
    } else {
      defaultDecision = o.retryOnNetworkError ?? true;
    }
    if (response?.ok) defaultDecision = false;

    let retry = defaultDecision;
    if (o.shouldRetry) {
      try {
        retry = o.shouldRetry({ ...outcome, defaultDecision }) ?? defaultDecision;
      } catch {
        retry = defaultDecision;
      }
    }
    retry = retry && methodAllowed && replayable && attempt < maxAttempts;

    let delayMs = 0;
    if (retry) {
      const retryAfter =
        response && (o.respectRetryAfter ?? true) && (response.status === 429 || response.status === 503)
          ? parseRetryAfter(response.headers.get('retry-after'), now())
          : undefined;
      delayMs =
        retryAfter !== undefined ? Math.min(retryAfter, o.maxRetryAfterMs ?? 60_000) : computeBackoff(attempt, o);
      if (o.maxElapsedMs !== undefined && now() - start + delayMs > o.maxElapsedMs) retry = false;
    }

    if (!retry) {
      if (response) {
        if (!response.ok && o.throwOnHttpError) {
          safeCall(o.hooks?.onFailure, outcome);
          throw new HttpError(response);
        }
        if (response.ok) safeCall(o.hooks?.onSuccess, { ...outcome, response });
        else safeCall(o.hooks?.onFailure, outcome);
        return response;
      }
      safeCall(o.hooks?.onFailure, outcome);
      throw attempt > 1 ? new RetryExhaustedError(attempt, error) : error;
    }

    if (response?.body) {
      try {
        await response.body.cancel();
      } catch {
        // ignore: discarding a response we are about to retry
      }
    }
    safeCall(o.hooks?.onRetry, { ...outcome, delayMs });
    await sleep(delayMs, callerSignal);
  }
}

function merge(a: ResilientFetchOptions, b: ResilientFetchOptions | undefined): ResilientFetchOptions {
  if (!b) return a;
  return { ...a, ...b, hooks: { ...a.hooks, ...b.hooks } };
}

/** Creates a fetch function with shared resilience defaults. Never patches the global fetch. */
export function createResilientFetch(defaults: ResilientFetchOptions = {}): ResilientFetch {
  return (input, init) => {
    if (!init) return run(input, undefined, defaults);
    const { resilience, ...rest } = init;
    return run(input, rest, merge(defaults, resilience));
  };
}

/** One-off helper: `resilientFetch(url, init, options)`. */
export function resilientFetch(input: RequestInfo | URL, init?: RequestInit, options: ResilientFetchOptions = {}): Promise<Response> {
  return run(input, init, options);
}
