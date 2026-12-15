import { ShortManifestResource } from "@stremio-addon/sdk";
import { Hono } from "hono";
import prometheusClient, {
  clientViews,
  currentVisitors,
  resourceViews,
} from "../../utils/analytic/prometheus.js";
import { umami } from "../../utils/analytic/umami.js";
import { API, STREAMS, SUBTITLES } from "../../utils/constant.js";
import { hashMD5 } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import { extractHeaderInfo } from "../../utils/ratelimit/limiter.js";

const VISITOR_TTL_MS = 15 * 60 * 1000;
const analytics = new Hono();
const visitorTimers = new Map<string, NodeJS.Timeout>();

if (ENV.PROMETHEUS_ENABLED) {
  analytics.get("/metrics", async (c) => {
    c.header("Content-Type", prometheusClient.register.contentType);
    return c.text(await prometheusClient.register.metrics(), 200);
  });
}

function classifyResource(url: string): ShortManifestResource | "api" {
  if (url.includes(`/${API}/`)) return "api";
  if (url.includes("/catalog")) return "catalog";
  if (url.includes("/meta")) return "meta";
  if (url.includes("/stream")) return "stream";
  if (url.includes("/subtitles")) return "subtitles";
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
    const { ip, origin, url, country, userAgent } = extractHeaderInfo(c);
    const key = hashMD5(`${ip}:${userAgent}`);
    const config = c.req.param("configBase64");
    const hideConfigUrl = config ? url.replace(`/${config}`, "") : url;
    const resource = classifyResource(url);

    const existingTimer = visitorTimers.get(key);
    if (!existingTimer) {
      Promise.resolve(
        umami?.track({ url: hideConfigUrl, ip, country, origin, userAgent }),
      ).catch(() => {});
    } else {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      visitorTimers.delete(key);
      currentVisitors?.set(visitorTimers.size);
    }, VISITOR_TTL_MS);
    timer.unref?.();
    visitorTimers.set(key, timer);

    resourceViews?.inc({ resource });
    currentVisitors?.set(visitorTimers.size);
    clientViews?.inc({ resource });
    await next();
  },
);

export default analytics;
