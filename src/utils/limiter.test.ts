import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

async function loadLimiterModule(trustProxy: "none" | "cloudflare" | "xff") {
  vi.resetModules();
  vi.doMock("./env.js", () => ({
    ENV: {
      TRUST_PROXY: trustProxy,
      DISPLAY_NAME: "yastream",
      LOG_LEVEL: "NONE",
    },
  }));
  const mod = await import("./ratelimit/limiter.js");
  const { Logger } = await import("./logger.js");
  return { ...mod, Logger };
}

describe("Native Rate Limiter (Hono middleware)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("enforces per-IP limit, sets Retry-After, isolates clients, and resets after window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    const { createResourceLimiter, Logger } = await loadLimiterModule("none");
    const app = new Hono();
    app.use(
      "/test",
      createResourceLimiter({
        resource: "test",
        windowMinutes: 1,
        limit: 2,
        logger: new Logger("LIMIT_TEST"),
        buildResponse: (c, remainingSeconds, waitText) =>
          c.json({ limited: true, remainingSeconds, waitText }, 429),
      }),
    );
    app.get("/test", (c) => c.text("ok"));

    const r1 = await app.request("/test", undefined, { remoteIp: "1.1.1.1" });
    const r2 = await app.request("/test", undefined, { remoteIp: "1.1.1.1" });
    const r3 = await app.request("/test", undefined, { remoteIp: "1.1.1.1" });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("Retry-After")).toBe("60");
    expect(await r3.json()).toEqual({
      limited: true,
      remainingSeconds: 60,
      waitText: "1 minutes",
    });

    // Separate IP keeps independent quota
    const other = await app.request("/test", undefined, {
      remoteIp: "2.2.2.2",
    });
    expect(other.status).toBe(200);

    // Advance past 1-minute window -> resets cleanly
    vi.advanceTimersByTime(60_001);
    const resetRes = await app.request("/test", undefined, {
      remoteIp: "1.1.1.1",
    });
    expect(resetRes.status).toBe(200);
  });

  it("extracts client IP according to TRUST_PROXY setting", async () => {
    const noneMod = await loadLimiterModule("none");
    const noneApp = new Hono();
    noneApp.get("/ip", (c) => c.text(noneMod.extractHeaderInfo(c).ip));
    const spoofAttempt = await noneApp.request(
      "/ip",
      {
        headers: {
          "x-forwarded-for": "9.9.9.9",
          "cf-connecting-ip": "8.8.8.8",
        },
      },
      { remoteIp: "198.51.100.10" },
    );
    expect(await spoofAttempt.text()).toBe("198.51.100.10");

    const cfMod = await loadLimiterModule("cloudflare");
    const cfApp = new Hono();
    cfApp.get("/ip", (c) => c.text(cfMod.extractHeaderInfo(c).ip));
    const cfRes = await cfApp.request(
      "/ip",
      { headers: { "cf-connecting-ip": "203.0.113.5" } },
      { remoteIp: "198.51.100.10" },
    );
    expect(await cfRes.text()).toBe("203.0.113.5");

    const xffMod = await loadLimiterModule("xff");
    const xffApp = new Hono();
    xffApp.get("/ip", (c) => c.text(xffMod.extractHeaderInfo(c).ip));
    const xffRes = await xffApp.request(
      "/ip",
      { headers: { "x-forwarded-for": "192.0.2.1, invalid, 203.0.113.9" } },
      { remoteIp: "198.51.100.10" },
    );
    expect(await xffRes.text()).toBe("203.0.113.9");
  });
});
