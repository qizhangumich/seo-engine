/** Retry with exponential backoff + jitter for errors marked retryable (429/5xx/network). */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 800): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const retryable = (e as { retryable?: boolean }).retryable || (e as Error).name === 'TypeError' || (e as Error).name === 'TimeoutError';
      if (!retryable || i === attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i + Math.random() * 250));
    }
  }
  throw last;
}

/** Run tasks with bounded concurrency. */
export async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

export const USER_AGENT = 'SEOEngineAudit/0.1 (owner-operated site audit)';
