# fetch-resilience-kit

[![CI](https://github.com/winplaybox-npm/fetch-resilience-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/winplaybox-npm/fetch-resilience-kit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/fetch-resilience-kit.svg)](https://www.npmjs.com/package/fetch-resilience-kit)

A small, typed wrapper around native `fetch` with safe retries, per-attempt timeouts, `Retry-After` support and clean cancellation. No runtime dependencies, no global monkey-patching.

## Install

```sh
npm install fetch-resilience-kit
```

Works anywhere native `fetch`, `AbortController` and `Response` exist: modern browsers, Node.js 20+, Deno, Bun and edge runtimes. The package is ESM-only.

## Usage

```ts
import { createResilientFetch, FetchTimeoutError, FetchAbortedError, RetryExhaustedError } from 'fetch-resilience-kit';

const api = createResilientFetch({
  timeoutMs: 5_000,  // per attempt
  maxAttempts: 4,    // first try + 3 retries
  maxElapsedMs: 20_000,
});

try {
  const res = await api('https://api.example.com/items', { signal: controller.signal });
  if (!res.ok) { /* non-retryable or exhausted HTTP status: handle it */ }
} catch (err) {
  if (err instanceof FetchAbortedError) { /* the caller cancelled */ }
  else if (err instanceof FetchTimeoutError) { /* single attempt timed out */ }
  else if (err instanceof RetryExhaustedError) { console.error(err.attempts, err.lastError); }
}
```

One-off calls:

```ts
import { resilientFetch } from 'fetch-resilience-kit';
const res = await resilientFetch(url, { headers }, { maxAttempts: 2 });
```

Per-request overrides go in `init.resilience` and are stripped before calling `fetch`:

```ts
await api('/orders/42', { method: 'PUT', body, resilience: { idempotent: true } });
```

## Default policy

| Setting | Default |
| --- | --- |
| `maxAttempts` | 3 |
| `retryMethods` | `GET`, `HEAD`, `OPTIONS` |
| `retryOnStatus` | 408, 425, 429, 500, 502, 503, 504 |
| `retryOnNetworkError` / `retryOnTimeout` | `true` |
| Backoff | exponential, `baseDelayMs` 250, `maxDelayMs` 10000, full jitter |
| `respectRetryAfter` | `true` for 429 / 503, capped by `maxRetryAfterMs` (60000) |
| `throwOnHttpError` | `false` (final non-2xx responses are returned) |

`POST`, `PATCH` and other non-idempotent methods are **never** replayed unless you set `idempotent: true` (for example when you send an idempotency key).

## Errors

| Error | When |
| --- | --- |
| `FetchAbortedError` | The caller's `AbortSignal` fired (also during a backoff delay). |
| `FetchTimeoutError` | One attempt exceeded `timeoutMs` and no retry followed. |
| `RetryExhaustedError` | More than one attempt was made and the last one failed with an error; see `lastError`. |
| `HttpError` | Final non-2xx response with `throwOnHttpError: true`. The body is left unread on `error.response`. |

## Options

`fetch`, `timeoutMs`, `maxAttempts`, `maxElapsedMs`, `retryOnStatus`, `retryOnNetworkError`, `retryOnTimeout`, `retryMethods`, `idempotent`, `respectRetryAfter`, `maxRetryAfterMs`, `baseDelayMs`, `maxDelayMs`, `jitter` (`'full' | 'equal' | 'none'`), `backoff(attempt)`, `shouldRetry(ctx)`, `throwOnHttpError`, `hooks` (`onAttempt`, `onRetry`, `onSuccess`, `onFailure`), and `random` / `now` / `sleep` for deterministic tests.

`shouldRetry` receives `{ attempt, method, url, elapsedMs, response?, error?, defaultDecision }` and returns `true`, `false` or `undefined` (keep default). Method and body-replay safety checks still apply after it.

Hooks are observational: exceptions thrown inside hooks are swallowed and can never change the result.

Helpers `parseRetryAfter(value, now)` and `computeBackoff(attempt, opts)` are exported too.

## Streaming and body replay

- `ReadableStream` request bodies are never retried, because they cannot be replayed.
- `Request` objects are cloned before each attempt that may be retried, so their body can be resent.
- Responses that are discarded in favour of a retry have their body cancelled to free the connection. The returned response is never read.

## Security considerations

- Retrying non-idempotent requests can duplicate side effects (payments, emails). Opt in per request only when the server deduplicates.
- `Retry-After` is capped so a hostile server cannot stall your client indefinitely.
- Timeouts are per attempt; combine with `maxElapsedMs` for an overall budget.

## License

MIT
