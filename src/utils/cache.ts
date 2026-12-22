import { metrics } from "./analytic/prometheus.js";
import { ENV } from "./env.js";
import { Logger, sanitizeUrl } from "./logger.js";

type CacheValue = {
  value: any;
  size: number;
  expiresAt: number;
};

export const TTL_SECS = {
  content: 24 * 60 * 60,
  provider: 4 * 60 * 60,
  stream: 0.5 * 60 * 60,
};
export const TTL_MS = {
  content: TTL_SECS.content * 1000,
  provider: TTL_SECS.provider * 1000,
  stream: TTL_SECS.stream * 1000,
};

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const PRESSURE_INTERVAL_MS = 30_000;
const logger = new Logger("CACHE");
const families = new Set([
  "content",
  "catalog",
  "meta",
  "streams",
  "subtitles",
  "url",
  "head",
  "tmdb",
  "probe",
  "provider",
  "mapping",
  "poster",
  "prefetch",
]);

export function cacheEvent(key: string, event: string) {
  if (!metrics.cache) return;
  const family = key.split(":", 1)[0]!;
  metrics.cache.inc({ family: families.has(family) ? family : "other", event });
}

class GlobalCache {
  private cache = new Map<string, CacheValue>();
  private MAX_BYTES = ENV.CACHE_SIZE_MB * 1024 * 1024;
  private currentByteSize = 0;
  private lastSweep = -Infinity;

  constructor() {
    const timer = setInterval(() => {
      this.sweepExpired();
    }, SWEEP_INTERVAL_MS);
    timer.unref?.();
  }

  // Reserved for infrequent, batched invalidations, never the request path.
  invalidate(matches: (key: string, value: unknown) => boolean) {
    for (const [key, entry] of this.cache) {
      if (matches(key, entry.value)) this.delete(key);
    }
  }

  private estimateEntryBytes(key: string, value: unknown): number | null {
    const keyBytes = key.length * 2;
    if (typeof value === "string") {
      return keyBytes + value.length * 2;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return keyBytes + 8;
    }
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) return null;
      return keyBytes + serialized.length * 2;
    } catch {
      return null;
    }
  }

  sweepExpired(now = Date.now()): number {
    this.lastSweep = now;
    cacheEvent("other", "sweep");
    let swept = 0;
    for (const [key, entry] of this.cache) {
      if (now >= entry.expiresAt) {
        this.currentByteSize -= entry.size;
        this.cache.delete(key);
        swept++;
      }
    }
    return swept;
  }

  /**
   * @param key Unique identifier (e.g., episode ID)
   * @param value Cached value (non-null, non-undefined)
   * @param ttlMs Time to live in milliseconds (default 2 hours)
   */
  set(key: string, value: any, ttlMs: number = 2 * 60 * 60 * 1000): void {
    if (value === undefined || value === null || ttlMs <= 0) return;
    const newSize = this.estimateEntryBytes(key, value);
    if (newSize === null) return;

    if (newSize > this.MAX_BYTES) {
      logger.warn(
        `Skipping oversized cache entry (${newSize}B) | ${sanitizeUrl(key)}`,
      );
      return;
    }

    this.delete(key);

    const now = Date.now();
    if (
      this.currentByteSize + newSize > this.MAX_BYTES &&
      now - this.lastSweep >= PRESSURE_INTERVAL_MS
    ) {
      this.sweepExpired(now);
    }

    while (
      this.currentByteSize + newSize > this.MAX_BYTES &&
      this.cache.size > 0
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      if (logger.isDebugEnabled()) {
        logger.debug(`Memory limit, evicting LRU | ${sanitizeUrl(oldestKey)}`);
      }
      cacheEvent(oldestKey, "eviction");
      this.delete(oldestKey);
    }

    const expiresAt = now + ttlMs;
    if (logger.isTraceEnabled())
      logger.trace(`Set ${ttlMs}ms | ${sanitizeUrl(key)}`);
    this.cache.set(key, { value, size: newSize, expiresAt });
    this.currentByteSize += newSize;
  }

  get<T = any>(key: string): T | null {
    return this.lookup(key)?.value ?? null;
  }

  getWithExpiry<T>(key: string) {
    const entry = this.lookup(key);
    return entry
      ? { value: entry.value as T, expiresAt: entry.expiresAt }
      : null;
  }

  private lookup(key: string): CacheValue | null {
    const entry = this.cache.get(key);
    if (!entry) {
      cacheEvent(key, "miss");
      return null;
    }
    if (Date.now() >= entry.expiresAt) {
      if (logger.isDebugEnabled())
        logger.debug(`Expired | ${sanitizeUrl(key)}`);
      cacheEvent(key, "expired");
      this.delete(key);
      return null;
    }
    cacheEvent(key, "hit");
    // Promote on access for O(1) LRU ordering
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  delete(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      this.currentByteSize -= entry.size;
      this.cache.delete(key);
    }
  }

  getCacheStats() {
    return {
      itemCount: this.cache.size,
      memoryUsed: (this.currentByteSize / (1024 * 1024)).toFixed(2),
      maxLimit: (this.MAX_BYTES / (1024 * 1024)).toFixed(2),
      usagePercent: ((this.currentByteSize / this.MAX_BYTES) * 100).toFixed(1),
    };
  }

  clearAll() {
    this.lastSweep = -Infinity;
    this.cache.clear();
    this.currentByteSize = 0;
  }
}

export const cache = new GlobalCache();
