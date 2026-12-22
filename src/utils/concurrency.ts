export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = Array.from<R>({ length: items.length });
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx] as T, idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

export function createSemaphore(maxConcurrent: number, maxWaiting = Infinity) {
  const limit = Math.max(1, maxConcurrent);
  let active = 0;
  const waiters: Array<() => void> = [];
  const background: Array<() => void> = [];

  async function acquire(
    signal?: AbortSignal,
    lowPriority = false,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (active < limit) {
      active++;
      return;
    }
    if (waiters.length + background.length >= maxWaiting) {
      throw new Error("Too many queued requests");
    }
    const queue = lowPriority ? background : waiters;
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        const idx = queue.indexOf(grant);
        if (idx >= 0) queue.splice(idx, 1);
        reject(signal?.reason);
      };
      queue.push(grant);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  function release(): void {
    const next = waiters.shift() ?? background.shift();
    if (next) {
      next();
    } else {
      active = Math.max(0, active - 1);
    }
  }

  return async function runLimited<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    lowPriority = false,
  ): Promise<T> {
    await acquire(signal, lowPriority);
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      release();
    }
  };
}

export function createSingleflight(onJoin?: (key: string) => void) {
  const inFlight = new Map<string, Promise<unknown>>();

  return function runOnce<T>(
    key: string,
    fn: () => Promise<T>,
    joined?: () => void,
  ): Promise<T> {
    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      onJoin?.(key);
      joined?.();
      return existing;
    }

    const promise = fn().finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key);
      }
    });
    inFlight.set(key, promise);
    return promise;
  };
}
