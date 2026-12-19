import { ShortManifestResource } from "@stremio-addon/sdk";
import { Hono } from "hono";
import prometheusClient, {
  currentVisitors,
  resourceViews,
} from "../../utils/analytic/prometheus.js";
import { umami } from "../../utils/analytic/umami.js";
import { API, STREAMS, SUBTITLES } from "../../utils/constant.js";
import { hashMD5, timingSafeEqualStrings } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import { Logger } from "../../utils/logger.js";
import {
  createResourceLimiter,
  extractHeaderInfo,
} from "../../utils/ratelimit/limiter.js";

const VISITOR_TTL_MS = 15 * 60 * 1000;
const MAX_TRACKED_VISITORS = 50_000;
const logger = new Logger("ANALYTICS");
const analytics = new Hono();
const visitorExpiry = new Map<string, number>();

const visitorSweepTimer = setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [key, expiresAt] of visitorExpiry) {
    if (expiresAt <= now) {
      visitorExpiry.delete(key);
      changed = true;
    }
  }
  if (changed) {
    currentVisitors?.set(visitorExpiry.size);
  }
}, 60_000);
visitorSweepTimer.unref?.();

if (ENV.PROMETHEUS_ENABLED) {
  const metricsLimiter = createResourceLimiter({
    resource: "metrics",
    windowMinutes: 1,
    limit: 60,
    logger,
    buildResponse: (c, remainingSeconds) =>
      c.text("Too Many Requests", 429, {
        "Retry-After": remainingSeconds.toString(),
      }),
  });

  analytics.use("/metrics", metricsLimiter);
  analytics.get("/metrics", async (c) => {
    if (ENV.METRICS_TOKEN) {
      const auth = c.req.header("authorization") || "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!token || !timingSafeEqualStrings(token, ENV.METRICS_TOKEN)) {
        return c.text("Unauthorized", 401, {
          "WWW-Authenticate": "Bearer",
        });
      }
    }
    c.header("Content-Type", prometheusClient.register.contentType);
    return c.text(await prometheusClient.register.metrics(), 200);
  });
}

function classifyResource(pathname: string): ShortManifestResource | "api" {
  if (pathname.startsWith(`/${API}/`)) return "api";
  if (pathname.startsWith("/catalog/")) return "catalog";
  if (pathname.startsWith("/meta/")) return "meta";
  if (pathname.startsWith("/stream/")) return "stream";
  if (pathname.startsWith("/subtitles/")) return "subtitles";
  return "api";
}

analytics.on(
  "GET",
  [
    "/:configBase64/catalog/*",
    "/:configBase64/meta/*",
    "/:configBase64/stream/*",
    "/:configBase64/subtitles/*",
    "/catalog/*",
    "/meta/*",
    "/stream/*",
    "/subtitles/*",
    `/${API}/${STREAMS}/*`,
    `/${API}/${SUBTITLES}/*`,
  ],
  async (c, next) => {
    await next();

    if (
      c.res.status < 200 ||
      c.res.status >= 300 ||
      c.res.headers.has("Retry-After")
    ) {
      return;
    }

    const { ip, origin, country, userAgent } = extractHeaderInfo(c);
    const key = hashMD5(`${ip}:${userAgent}`);
    const config = c.req.param("configBase64");
    const pathname =
      config && c.req.path.startsWith(`/${config}/`)
        ? c.req.path.slice(config.length + 1)
        : c.req.path;
    const search = new URL(c.req.url).search;
    const resource = classifyResource(pathname);
    const now = Date.now();
    const existingExpiry = visitorExpiry.get(key);
    const isNewVisitor = existingExpiry === undefined || existingExpiry <= now;

    if (isNewVisitor) {
      if (visitorExpiry.size >= MAX_TRACKED_VISITORS && !visitorExpiry.has(key)) {
        const oldestKey = visitorExpiry.keys().next().value;
        if (oldestKey !== undefined) visitorExpiry.delete(oldestKey);
      }
      Promise.resolve(
        umami?.track({
          url: `${pathname}${search}`,
          ip,
          country,
          origin,
          userAgent,
        }),
      ).catch(() => {});
    } else {
      visitorExpiry.delete(key);
    }

    visitorExpiry.set(key, now + VISITOR_TTL_MS);
    resourceViews?.inc({ resource });
    currentVisitors?.set(visitorExpiry.size);
  },
);

export default analytics;
