import { AxiosError } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axiosGet, axiosHead, axiosPost } from "../src/utils/axios.js";
import { cache } from "../src/utils/cache.js";
import { ENV } from "../src/utils/env.js";
import { RateLimitError } from "../src/utils/error.js";
import { Operation, withOperation } from "../src/utils/operation.js";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("axios", async (original) => {
  const actual = await original<typeof import("axios")>();
  return {
    ...actual,
    default: {
      ...actual.default,
      create: () => ({
        get: send,
        post: send,
        head: send,
        interceptors: { response: { use: vi.fn() } },
      }),
    },
  };
});
const root = "https://api.tmdb.org/3";
const request = (id: number) => axiosGet(`${root}/tv/${id}`, undefined, 0);
function limited(delay: string) {
  return Object.assign(new AxiosError("limited"), {
    response: { status: 429, headers: { "retry-after": delay } },
  });
}
beforeEach(() => {
  cache.clearAll();
  send.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("request lifecycle", () => {
  it("limits actual TMDB attempts across pages after deduplication", async () => {
    let active = 0,
      peak = 0;
    send.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return { data: { ok: true } };
    });
    const pages = Array.from({ length: 40 }, (_, i) => request(i % 20));
    await Promise.all(pages);
    expect(peak).toBeLessThanOrEqual(ENV.TMDB_CONCURRENCY);
    expect(send).toHaveBeenCalledTimes(20);
  });

  it("keeps different request headers separate and never shares an aborted subscriber", async () => {
    send.mockImplementation(async (_url, config) => ({
      data: config.headers.Authorization,
    }));
    const target = "https://provider.example/show";
    const access = (value: string) =>
      axiosGet(target, { headers: { Authorization: value } });
    const controller = new AbortController();
    controller.abort();
    const results = await Promise.all([
      access("a"),
      access("a"),
      access("b"),
      axiosGet(target, {
        headers: { Authorization: "a" },
        signal: controller.signal,
      }),
    ]);
    expect(results).toEqual(["a", "a", "b", null]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps caller cancellation separate from an upstream timeout", async () => {
    const controller = new AbortController();
    controller.abort();
    const operation: Operation = {};
    const result = await withOperation(operation, () =>
      axiosGet("https://provider.example/cancelled", {
        signal: controller.signal,
      }),
    );
    expect(result).toBeNull();
    expect(operation.failure).toBe("cancelled");
    expect(send).not.toHaveBeenCalled();
  });

  it("caps GET, HEAD and POST timeouts after user settings and skips retries outside the remaining budget", async () => {
    vi.useFakeTimers();
    const operation: Operation = {
      deadline: performance.now() + 400,
      signal: new AbortController().signal,
    };
    const url = "https://provider.example/budget";
    send.mockResolvedValue({ data: { ok: true } });
    await withOperation(operation, async () => {
      await axiosGet(url, { timeout: 10_000 });
      await vi.advanceTimersByTimeAsync(150);
      await axiosHead(url, { timeout: 10_000 });
      await axiosPost(url, "fixture", { timeout: 10_000 });
      send.mockRejectedValueOnce(limited("10"));
      await expect(axiosGet(url + "/limited")).rejects.toBeInstanceOf(
        RateLimitError,
      );
    });
    expect(send.mock.calls.map((args) => args.at(-1).timeout)).toEqual([
      400, 250, 250, 250,
    ]);
    expect(operation.failure).toBe("limited");
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("honors Retry-After and pauses background work without retry storms", async () => {
    vi.useFakeTimers();
    send
      .mockRejectedValueOnce(limited("1"))
      .mockResolvedValue({ data: { id: 123 } });
    const slow = request(123);
    await vi.advanceTimersByTimeAsync(999);
    expect(send).toHaveBeenCalledTimes(1);
    await expect(
      withOperation({ background: true }, () => request(124)),
    ).rejects.toBeInstanceOf(RateLimitError);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await slow).toEqual({ id: 123 });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("cache pressure", () => {
  it("scans at most once per cooldown while still enforcing LRU, expiry and byte limits", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const state = cache as unknown as {
      MAX_BYTES: number;
      currentByteSize: number;
    };
    const oldLimit = state.MAX_BYTES;
    const sweep = vi.spyOn(cache, "sweepExpired");
    try {
      state.MAX_BYTES = 1050;
      const value = "x".repeat(240);
      for (let i = 0; i < 500; i++) {
        cache.set(`key${i}`, value, 30_000);
        expect(state.currentByteSize).toBeLessThanOrEqual(state.MAX_BYTES);
      }
      expect(sweep).toHaveBeenCalledTimes(1);
      expect(cache.get("key498")).toBe(value);
      cache.set("new", value, 30_000);
      expect(cache.get("key499")).toBeNull();
      vi.setSystemTime(Date.now() + 30_001);
      cache.set("after", value, 10_000);
      expect(sweep).toHaveBeenCalledTimes(2);
      expect(cache.getCacheStats().itemCount).toBe(1);
      expect(cache.getWithExpiry("after")?.expiresAt).toBe(Date.now() + 10_000);
      cache.clearAll();
      expect(state.currentByteSize).toBe(0);
    } finally {
      state.MAX_BYTES = oldLimit;
      cache.clearAll();
    }
  });
});
