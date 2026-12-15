import { setKvs } from "../db/queries.js";
import { EKVInsert } from "../db/schema/kv.js";
import { ENV } from "./env.js";
import { handleError } from "./error.js";
import { Logger } from "./logger.js";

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

const logger = new Logger("CACHE");
class GlobalCache {
  private cache = new Map<string, CacheValue>();
  private MAX_BYTES = ENV.CACHE_SIZE_MB * 1024 * 1024;
  private currentByteSize = 0;

  /**
   * @param key Unique identifier (e.g., episode ID)
   * @param value Cached value
   * @param ttlMs Time to live in milliseconds (default 2 hours)
   */
  set(key: string, value: any, ttlMs: number = 2 * 60 * 60 * 1000): void {
    if (value === undefined) return;
    let serializedLength = 0;
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) return;
      serializedLength = serialized.length;
    } catch {
      return;
    }

    // Approximate 2 bytes per UTF-16 char
    const newSize = serializedLength * 2;
    if (newSize > this.MAX_BYTES) {
      logger.warn(`Skipping oversized cache entry (${newSize}B) | ${key}`);
      return;
    }

    this.delete(key);

    while (
      this.currentByteSize + newSize > this.MAX_BYTES &&
      this.cache.size > 0
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      logger.log(`Memory Limit. Evicting oldest | ${oldestKey}`);
      this.delete(oldestKey);
    }

    const expiresAt = Date.now() + ttlMs;
    logger.trace(`Set ${ttlMs}ms | ${key}`);
    this.cache.set(key, { value, size: newSize, expiresAt });
    this.currentByteSize += newSize;
  }

  get(key: string): any | null {
    const entry = this.cache.get(key);
    if (!entry) {
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      logger.log(`Expired | ${key}`);
      this.delete(key);
      return null;
    }
    return entry.value;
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
    this.cache.clear();
    this.currentByteSize = 0;
  }

  async persistDb() {
    logger.log(`Persisting cache...`);
    try {
      const now = Date.now();
      const kvCache: EKVInsert[] = [];
      for (const [key, entry] of this.cache.entries()) {
        if (entry.expiresAt <= now) continue;
        kvCache.push({
          key,
          createdAt: now,
          value: JSON.stringify(entry.value),
          size: entry.size,
          expiresAt: entry.expiresAt,
        });
      }
      if (kvCache.length > 0) {
        await setKvs(kvCache);
      }
    } catch (e) {
      handleError(e, logger, `Failed to persist cache to DB`);
    }
  }
}

export const cache = new GlobalCache();
