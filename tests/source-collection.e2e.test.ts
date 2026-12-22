import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskQueue } from "../src/service/background/queue.js";
import {
  callProvider,
  collectSources,
  RequestTiming,
} from "../src/service/resource/provider-results.js";
import { urlExpiry } from "../src/utils/url-validation.js";
import { Provider } from "../src/source/provider.js";
import { cache } from "../src/utils/cache.js";
import {
  createSemaphore,
  createSingleflight,
} from "../src/utils/concurrency.js";
import { ENV } from "../src/utils/env.js";
import {
  confirmedMiss,
  currentOperation,
  limitValidity,
  recordFailure,
} from "../src/utils/operation.js";

const sources = [Provider.KISSKH, Provider.ASIANTV];
const fast = { url: "https://cdn.example/fast.m3u8" };
const slow = { url: "https://cdn.example/slow.m3u8" };
type Item = { url?: string; externalUrl?: string };
const content = vi.fn(async () => ({ id: "123" }));
function collect(
  load: (provider: Provider) => Promise<Item[]>,
  scope = "one",
  providers = sources,
  timing = new RequestTiming(),
) {
  return collectSources<Item, { id: string }>(
    "stream",
    scope,
    providers,
    timing,
    content,
    load,
  );
}
const original = {
  breaker: ENV.PROVIDER_CIRCUIT_BREAKER,
  timeout: ENV.PROVIDER_TIMEOUT_MS,
};

beforeEach(() => {
  cache.clearAll();
  content.mockClear();
  ENV.PROVIDER_CIRCUIT_BREAKER = false;
  ENV.PROVIDER_TIMEOUT_MS = 0;
});
afterEach(() => {
  ENV.PROVIDER_CIRCUIT_BREAKER = original.breaker;
  ENV.PROVIDER_TIMEOUT_MS = original.timeout;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("full selected source collection", () => {
  it("shares ten misses and waits for a source eight seconds after the first URL, preserving provider order", async () => {
    vi.useFakeTimers();
    const timing = new RequestTiming();
    const load = vi.fn(async (name: Provider) => {
      const first = name === Provider.ASIANTV;
      await new Promise((resolve) => setTimeout(resolve, first ? 100 : 8100));
      return [first ? fast : slow];
    });
    let completed = 0;
    const all = Array.from({ length: 10 }, (_, i) =>
      collect(load, "one", sources, i ? new RequestTiming() : timing).then(
        (result) => {
          completed++;
          return result;
        },
      ),
    );
    await vi.advanceTimersByTimeAsync(8000);
    expect(completed).toBe(0);
    expect(content).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    const results = await Promise.all(all);
    for (const result of results) expect(result.items).toEqual([slow, fast]);
    expect(timing.providerCount).toBe(2);
    expect(timing.firstAt! - timing.start).toBe(100);
    expect(performance.now() - timing.firstAt!).toBe(8000);
    expect(timing.result).toBe("complete");
    const hit = new RequestTiming();
    await collect(load, "one", sources, hit);
    expect(hit.state).toBe("hit");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("reuses just the successful provider when a sibling fails or returns a job notice", async () => {
    const load = vi.fn(async (name: Provider): Promise<Item[]> => {
      if (name === Provider.KISSKH) return [fast];
      recordFailure("timeout");
      return [];
    });
    const first = await collect(load);
    expect(first).toEqual({ items: [fast] });
    load.mockResolvedValueOnce([{ externalUrl: "https://example.org/queue" }]);
    const second = await collect(load);
    expect(second.cacheMaxAge).toBeUndefined();
    expect(second.items).toHaveLength(2);
    load.mockResolvedValueOnce([slow]);
    const third = await collect(load);
    expect(third.items).toEqual([fast, slow]);
    expect(third.cacheMaxAge).toBeGreaterThan(0);
    expect(load.mock.calls.map(([provider]) => provider)).toEqual([
      Provider.KISSKH,
      Provider.ASIANTV,
      Provider.ASIANTV,
      Provider.ASIANTV,
    ]);
  });

  it("keeps notices separate from playable URLs", async () => {
    const timing = new RequestTiming();
    const result = await collect(
      async () => [{ externalUrl: "https://example.org/queue" }],
      "one",
      sources,
      timing,
    );
    expect(result.cacheMaxAge).toBeUndefined();
    expect(timing.firstAt).toBeUndefined();
    expect(timing.result).toBe("pending");
  });

  it("shares overlapping provider work, isolates distinct scopes and never resets expiry on a hit", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => {
      limitValidity(Date.now() + 90_000);
      return [fast];
    });
    const [one, both] = await Promise.all([
      collect(load, "one", [Provider.KISSKH]),
      collect(load),
    ]);
    expect(one.cacheMaxAge).toBe(90);
    expect(both.cacheMaxAge).toBe(90);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(89_001);
    expect((await collect(load)).cacheMaxAge).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
    await collect(load, "two");
    expect(load).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1000);
    await collect(load);
    expect(load).toHaveBeenCalledTimes(6);
    expect(urlExpiry("https://cdn.example/media?expires=1910000000")).toBe(
      1910000000000,
    );
  });

  it("does not return a signed link that expires while another provider is still resolving", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_900_000_000_000);
    const expiring = "https://cdn.example/early.m3u8?expires=1900000001";
    expect(
      urlExpiry(
        `https://addon.example/subtitle/${encodeURIComponent(expiring)}`,
      ),
    ).toBe(1_900_000_001_000);
    const proxied = `https://proxy.example/base/proxy/hls/manifest.m3u8?d=${encodeURIComponent(expiring)}`;
    const result = collect(async (name) => {
      if (name === Provider.ASIANTV)
        return [{ url: expiring }, { url: proxied }];
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return [slow];
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toEqual({ items: [slow] });
  });

  it("uses the expiry inside a MediaFlow transcode URL but ignores unrelated query parameters", () => {
    const encoded = encodeURIComponent(
      "https://cdn.example/video?Expires=1900000001000",
    );
    expect(
      urlExpiry(
        `https://proxy.example/proxy/transcode/playlist.m3u8?d=${encoded}`,
      ),
    ).toBe(1_900_000_001_000);
    expect(urlExpiry(`https://cdn.example/other?d=${encoded}`)).toBe(Infinity);
    expect(urlExpiry("https://cdn.example/video?exp=3600")).toBe(Infinity);
  });

  it("only holds a confirmed no-match for 30 seconds, never a failure disguised as []", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => {
      confirmedMiss();
      return [];
    });
    for (let i = 0; i < 2; i++)
      await collect(load, "empty", [Provider.ASIANTV]);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_001);
    await collect(load, "empty", [Provider.ASIANTV]);
    expect(load).toHaveBeenCalledTimes(2);
    const failed = vi.fn(async () => {
      confirmedMiss();
      recordFailure("limited");
      return [];
    });
    for (let i = 0; i < 2; i++)
      await collect(failed, "failed", [Provider.ASIANTV]);
    expect(failed).toHaveBeenCalledTimes(2);
  });

  it("aborts an opted-in provider timeout and keeps the successful sibling", async () => {
    vi.useFakeTimers();
    ENV.PROVIDER_TIMEOUT_MS = 200;
    let signal: AbortSignal | undefined;
    const result = collect(async (name) => {
      if (name === Provider.ASIANTV) return [fast];
      signal = currentOperation()!.signal;
      return new Promise<Item[]>((_resolve, reject) =>
        signal!.addEventListener("abort", () => reject(signal!.reason)),
      );
    });
    await vi.advanceTimersByTimeAsync(201);
    expect(signal?.aborted).toBe(true);
    expect(await result).toEqual({ items: [fast] });
  });

  it("counts only transient failures, serves hot entries and admits one half-open trial", async () => {
    vi.useFakeTimers();
    ENV.PROVIDER_CIRCUIT_BREAKER = true;
    const provider = Provider.KISSBAE;
    const live = vi.fn(async () => [fast]);
    await collect(live, "hot", [provider]);
    const outage = vi.fn(async () => {
      recordFailure("failed");
      return [];
    });
    const call = (load: () => Promise<Item[]>) =>
      callProvider("stream", provider, load, (items) => items.length > 0);
    for (let i = 0; i < 6; i++)
      await call(async () => {
        recordFailure("auth");
        return [];
      });
    for (let i = 0; i < 6; i++) await call(outage);
    expect(outage).toHaveBeenCalledTimes(5);
    expect((await collect(live, "hot", [provider])).items).toEqual([fast]);
    expect(live).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_001);
    const trial = call(live);
    expect((await call(live)).operation.failure).toBe("unavailable");
    expect((await trial).value).toEqual([fast]);
    expect((await call(live)).value).toEqual([fast]);
    expect(live).toHaveBeenCalledTimes(3);
  });
});

describe("bounded shared work", () => {
  it("removes rejected work so later calls can retry", async () => {
    const once = createSingleflight();
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(7);
    await expect(once("same", load)).rejects.toThrow("offline");
    expect(await once("same", load)).toBe(7);
  });

  it("removes cancelled waiters and gives foreground work priority", async () => {
    const limit = createSemaphore(1, 2);
    const events: string[] = [];
    const controller = new AbortController();
    const first = limit(async () => {
      events.push("first");
    });
    const cancelled = limit(async () => {
      events.push("cancelled");
    }, controller.signal);
    controller.abort();
    const low = limit(
      async () => {
        events.push("background");
      },
      undefined,
      true,
    );
    const high = limit(async () => {
      events.push("foreground");
    });
    await expect(cancelled).rejects.toBeDefined();
    await Promise.all([first, low, high]);
    expect(events).toEqual(["first", "foreground", "background"]);
  });

  it("aborts an active probe and drops queued probes at the shutdown deadline", async () => {
    const queue = new TaskQueue(1, 1);
    const dropped = vi.fn(async () => {});
    let signal: AbortSignal | undefined;
    const started = new Promise<void>((ready) => {
      queue.enqueue("probe", "first", async () => {
        signal = currentOperation()!.signal!;
        ready();
        await new Promise<void>((resolve) =>
          signal!.addEventListener("abort", () => resolve(), { once: true }),
        );
      });
    });
    await started;
    queue.enqueue("probe", "other", dropped);
    await queue.drain(5);
    expect(signal?.aborted).toBe(true);
    expect(dropped).not.toHaveBeenCalled();
  });

  it("coalesces tasks, bounds the queue and drains it before shutdown", async () => {
    const queue = new TaskQueue(1, 1);
    const events: string[] = [];
    const work = async () => {
      events.push("one");
    };
    expect(queue.enqueue("write", "one", work)).toBe(true);
    expect(queue.enqueue("write", "one", work)).toBe(true);
    expect(
      queue.enqueue("write", "two", async () => {
        events.push("two");
      }),
    ).toBe(true);
    expect(queue.enqueue("write", "full", work)).toBe(false);
    await queue.drain(1000);
    expect(events).toEqual(["one", "two"]);
    expect(queue.enqueue("write", "after", work)).toBe(false);
  });
});
