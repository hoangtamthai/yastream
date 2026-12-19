import { afterEach, describe, expect, it, vi } from "vitest";

async function loadCacheWithLimitMb(sizeMb: number) {
  vi.resetModules();
  vi.doMock("./env.js", () => ({
    ENV: {
      CACHE_SIZE_MB: sizeMb,
      LOG_LEVEL: "NONE",
    },
  }));
  const mod = await import("./cache.js");
  return mod.cache;
}

describe("GlobalCache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("promotes accessed entries so LRU eviction drops the oldest unused key", async () => {
    // 0.001 MB = 1048.576 bytes; each entry is ~500 bytes (250 chars * 2)
    const cache = await loadCacheWithLimitMb(0.001);
    const payload = "x".repeat(240);

    cache.set("k1", payload, 60_000);
    cache.set("k2", payload, 60_000);
    expect(cache.get("k1")).toBe(payload); // promotes k1 past k2

    cache.set("k3", payload, 60_000); // evicts k2, keeps k1 & k3
    expect(cache.get("k1")).toBe(payload);
    expect(cache.get("k2")).toBeNull();
    expect(cache.get("k3")).toBe(payload);
  });

  it("expires entries past TTL and sweeps stale items to reclaim tracked bytes", async () => {
    const cache = await loadCacheWithLimitMb(1);
    cache.set("ephemeral", "hello", 100);
    expect(cache.getCacheStats().itemCount).toBe(1);

    const swept = cache.sweepExpired(Date.now() + 500);
    expect(swept).toBe(1);
    expect(cache.get("ephemeral")).toBeNull();
    expect(cache.getCacheStats().itemCount).toBe(0);
    expect(cache.getCacheStats().memoryUsed).toBe("0.00");
  });

  it("skips oversized entries larger than MAX_BYTES", async () => {
    const cache = await loadCacheWithLimitMb(0.001);
    cache.set("too-big", "y".repeat(2000), 60_000);
    expect(cache.get("too-big")).toBeNull();
    expect(cache.getCacheStats().itemCount).toBe(0);
  });
});
