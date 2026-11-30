import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FetchAbortedError,
  FetchTimeoutError,
  HttpError,
  RetryExhaustedError,
  computeBackoff,
  createResilientFetch,
  parseRetryAfter,
  resilientFetch,
  type FetchLike,
} from '../src/index.js';

const res = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(status === 204 ? null : `status ${status}`, { status, headers });

function seq(...steps: Array<Response | Error>): FetchLike & { calls: number } {
  const fn = vi.fn(async () => {
    const step = steps[Math.min(fn.mock.calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step as Response;
  }) as unknown as FetchLike & { calls: number; mock: { calls: unknown[] } };
  Object.defineProperty(fn, 'calls', { get: () => (fn as unknown as { mock: { calls: unknown[] } }).mock.calls.length });
  return fn;
}

const noSleep = { sleep: async () => {}, random: () => 0.5 };

afterEach(() => {
  vi.useRealTimers();
});

describe('success and status policy', () => {
  it('returns 2xx immediately', async () => {
    const f = seq(res(200));
    const r = await resilientFetch('https://x.test', undefined, { fetch: f, ...noSleep });
    expect(r.status).toBe(200);
    expect(f.calls).toBe(1);
  });

  it('does not retry 4xx (other than 408/425/429)', async () => {
    const f = seq(res(404), res(200));
    const r = await resilientFetch('https://x.test', undefined, { fetch: f, ...noSleep });
    expect(r.status).toBe(404);
    expect(f.calls).toBe(1);
  });

  it('retries 5xx until success', async () => {
    const f = seq(res(500), res(502), res(200));
    const r = await resilientFetch('https://x.test', undefined, { fetch: f, ...noSleep });
    expect(r.status).toBe(200);
    expect(f.calls).toBe(3);
  });

  it('returns the last response when retries are exhausted', async () => {
    const f = seq(res(503));
    const r = await resilientFetch('https://x.test', undefined, { fetch: f, maxAttempts: 2, ...noSleep });
    expect(r.status).toBe(503);
    expect(f.calls).toBe(2);
  });

  it('throws HttpError without consuming the body when throwOnHttpError is set', async () => {
    const f = seq(res(400));
    const err = await resilientFetch('https://x.test', undefined, { fetch: f, throwOnHttpError: true, ...noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(400);
    expect(err.response.bodyUsed).toBe(false);
    expect(await err.response.text()).toBe('status 400');
  });
});

describe('network errors', () => {
  it('retries network errors and throws RetryExhaustedError', async () => {
    const f = seq(new TypeError('fetch failed'));
    const err = await resilientFetch('https://x.test', undefined, { fetch: f, maxAttempts: 3, ...noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(err.attempts).toBe(3);
    expect(err.lastError).toBeInstanceOf(TypeError);
  });

  it('rethrows the original error when only one attempt is allowed', async () => {
    const f = seq(new TypeError('fetch failed'));
    await expect(resilientFetch('https://x.test', undefined, { fetch: f, maxAttempts: 1 })).rejects.toBeInstanceOf(TypeError);
  });

  it('can disable network-error retries', async () => {
    const f = seq(new TypeError('x'), res(200));
    await expect(resilientFetch('https://x.test', undefined, { fetch: f, retryOnNetworkError: false, ...noSleep })).rejects.toBeInstanceOf(TypeError);
    expect(f.calls).toBe(1);
  });
});

describe('method and body safety', () => {
  it('does not retry POST by default', async () => {
    const f = seq(res(503), res(200));
    const r = await resilientFetch('https://x.test', { method: 'POST', body: 'a' }, { fetch: f, ...noSleep });
    expect(r.status).toBe(503);
    expect(f.calls).toBe(1);
  });

  it('retries an explicitly idempotent PUT', async () => {
    const f = seq(res(503), res(200));
    const r = await resilientFetch('https://x.test', { method: 'PUT', body: 'a' }, { fetch: f, idempotent: true, ...noSleep });
    expect(r.status).toBe(200);
    expect(f.calls).toBe(2);
  });

  it('never retries a ReadableStream body', async () => {
    const f = seq(res(503), res(200));
    const body = new ReadableStream({ start: (c) => c.close() });
    const r = await resilientFetch('https://x.test', { method: 'PUT', body, duplex: 'half' } as RequestInit, { fetch: f, idempotent: true, ...noSleep });
    expect(r.status).toBe(503);
    expect(f.calls).toBe(1);
  });

  it('clones Request inputs so each attempt has a fresh body', async () => {
    const bodies: string[] = [];
    let n = 0;
    const f: FetchLike = async (input) => {
      bodies.push(await (input as Request).text());
      return res(++n < 2 ? 503 : 200);
    };
    const req = new Request('https://x.test', { method: 'PUT', body: 'payload' });
    const r = await resilientFetch(req, undefined, { fetch: f, idempotent: true, ...noSleep });
    expect(r.status).toBe(200);
    expect(bodies).toEqual(['payload', 'payload']);
  });
});

describe('Retry-After', () => {
  it('parses delta-seconds and HTTP-date', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parseRetryAfter('5', now)).toBe(5000);
    expect(parseRetryAfter(new Date(now + 3000).toUTCString(), now)).toBe(3000);
    expect(parseRetryAfter(new Date(now - 3000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter('-1', now)).toBeUndefined();
    expect(parseRetryAfter('', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });

  it('uses Retry-After for 429 and caps it', async () => {
    const delays: number[] = [];
    const f = seq(res(429, { 'retry-after': '2' }), res(503, { 'retry-after': '3600' }), res(200));
    const r = await resilientFetch('https://x.test', undefined, {
      fetch: f,
      maxRetryAfterMs: 10_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(r.status).toBe(200);
    expect(delays).toEqual([2000, 10_000]);
  });

  it('falls back to backoff when Retry-After is ignored', async () => {
    const delays: number[] = [];
    const f = seq(res(429, { 'retry-after': '2' }), res(200));
    await resilientFetch('https://x.test', undefined, {
      fetch: f,
      respectRetryAfter: false,
      jitter: 'none',
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(delays).toEqual([100]);
  });
});

describe('backoff and jitter', () => {
  it('grows exponentially and is capped', () => {
    expect(computeBackoff(1, { jitter: 'none', baseDelayMs: 100 })).toBe(100);
    expect(computeBackoff(3, { jitter: 'none', baseDelayMs: 100 })).toBe(400);
    expect(computeBackoff(20, { jitter: 'none', baseDelayMs: 100, maxDelayMs: 1000 })).toBe(1000);
  });

  it('keeps jitter within bounds', () => {
    for (const r of [0, 0.25, 0.999]) {
      const full = computeBackoff(3, { baseDelayMs: 100, random: () => r });
      expect(full).toBeGreaterThanOrEqual(0);
      expect(full).toBeLessThan(400);
      const equal = computeBackoff(3, { baseDelayMs: 100, jitter: 'equal', random: () => r });
      expect(equal).toBeGreaterThanOrEqual(200);
      expect(equal).toBeLessThan(400);
    }
  });

  it('stops when maxElapsedMs would be exceeded', async () => {
    const f = seq(res(503), res(200));
    const r = await resilientFetch('https://x.test', undefined, { fetch: f, maxElapsedMs: 50, jitter: 'none', baseDelayMs: 100, sleep: async () => {} });
    expect(r.status).toBe(503);
    expect(f.calls).toBe(1);
  });
});

const hanging: FetchLike = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
  });

describe('timeout and abort', () => {
  it('times out an attempt with FetchTimeoutError', async () => {
    vi.useFakeTimers();
    const p = resilientFetch('https://x.test', undefined, { fetch: hanging, timeoutMs: 1000, maxAttempts: 1 });
    const assertion = expect(p).rejects.toBeInstanceOf(FetchTimeoutError);
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });

  it('retries timeouts and reports the timeout as lastError', async () => {
    vi.useFakeTimers();
    const p = resilientFetch('https://x.test', undefined, { fetch: hanging, timeoutMs: 100, maxAttempts: 2, jitter: 'none', baseDelayMs: 10 });
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(500);
    const err = await caught;
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(err.lastError).toBeInstanceOf(FetchTimeoutError);
  });

  it('distinguishes caller abort from timeout', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const p = resilientFetch('https://x.test', { signal: ac.signal }, { fetch: hanging, timeoutMs: 10_000 });
    const assertion = expect(p).rejects.toBeInstanceOf(FetchAbortedError);
    await vi.advanceTimersByTimeAsync(10);
    ac.abort();
    await assertion;
  });

  it('abort during a backoff delay stops promptly', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const f = seq(res(503), res(200));
    const p = resilientFetch('https://x.test', { signal: ac.signal }, { fetch: f, jitter: 'none', baseDelayMs: 60_000 });
    const assertion = expect(p).rejects.toBeInstanceOf(FetchAbortedError);
    await vi.advanceTimersByTimeAsync(5);
    ac.abort();
    await assertion;
    expect(f.calls).toBe(1);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const f = seq(res(200));
    await expect(resilientFetch('https://x.test', { signal: AbortSignal.abort() }, { fetch: f })).rejects.toBeInstanceOf(FetchAbortedError);
    expect(f.calls).toBe(0);
  });
});

describe('factory, overrides and hooks', () => {
  it('merges per-request overrides and strips them from fetch init', async () => {
    const inits: Array<RequestInit | undefined> = [];
    const f: FetchLike = async (_i, init) => {
      inits.push(init);
      return res(503);
    };
    const rf = createResilientFetch({ fetch: f, maxAttempts: 5, ...noSleep });
    await rf('https://x.test', { resilience: { maxAttempts: 2 } });
    expect(inits).toHaveLength(2);
    expect(inits[0]).not.toHaveProperty('resilience');
  });

  it('supports a custom retry predicate', async () => {
    const f = seq(res(404), res(200));
    const r = await resilientFetch('https://x.test', undefined, {
      fetch: f,
      ...noSleep,
      shouldRetry: ({ response }) => (response?.status === 404 ? true : undefined),
    });
    expect(r.status).toBe(200);
  });

  it('calls hooks and ignores hook exceptions', async () => {
    const events: string[] = [];
    const f = seq(res(500), res(200));
    const r = await resilientFetch('https://x.test', undefined, {
      fetch: f,
      ...noSleep,
      hooks: {
        onAttempt: ({ attempt }) => {
          events.push(`attempt${attempt}`);
          throw new Error('hook bug');
        },
        onRetry: ({ delayMs }) => events.push(`retry:${delayMs}`),
        onSuccess: () => events.push('success'),
        onFailure: () => events.push('failure'),
      },
    });
    expect(r.status).toBe(200);
    expect(events).toEqual(['attempt1', 'retry:125', 'attempt2', 'success']);
  });

  it('never patches globalThis.fetch', () => {
    const before = globalThis.fetch;
    createResilientFetch();
    expect(globalThis.fetch).toBe(before);
  });
});
