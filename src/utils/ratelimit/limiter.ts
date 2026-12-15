import { Context } from "hono";
import { rateLimiter } from "hono-rate-limiter";
import { resourceRatelimit } from "../analytic/prometheus.js";
import { ENV } from "../env.js";
import { Logger } from "../logger.js";

export interface RouteLimiterConfig {
  route: string;
  limiter: ReturnType<typeof rateLimiter>;
}

export function extractHeaderInfo(c: Context) {
  const cfIp = c.req.header("cf-connecting-ip");
  const xff = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = cfIp || xff || "unknown";
  const country = c.req.header("cf-ipcountry") || "";
  const url = c.req.url;
  const origin = c.req.header("origin") || c.req.header("referer") || "";
  const userAgent = c.req.header("user-agent") || "";
  return { ip, country, url, origin, userAgent };
}

export function getRetryAfterText(remainingSeconds: number) {
  if (remainingSeconds < 60) {
    return `${remainingSeconds} seconds`;
  }
  const minutes = Math.ceil(remainingSeconds / 60);
  return `${minutes} minutes`;
}

export function getRemainingBucket(
  remainingSeconds: number,
  windowMinutes: number,
): "HIGH" | "MEDIUM" | "LOW" {
  const windowSeconds = Math.max(windowMinutes * 60, 1);
  const ratio = remainingSeconds / windowSeconds;
  if (ratio > 0.66) return "HIGH";
  if (ratio > 0.33) return "MEDIUM";
  return "LOW";
}

export interface CreateRateLimiterOptions {
  resource: string;
  windowMinutes: number;
  limit: number;
  logger: Logger;
  buildResponse: (
    c: Context,
    remainingSeconds: number,
    waitText: string,
  ) => Response;
}

export function createResourceLimiter({
  resource,
  windowMinutes,
  limit,
  logger,
  buildResponse,
}: CreateRateLimiterOptions) {
  return rateLimiter({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    keyGenerator: (c) => extractHeaderInfo(c).ip,
    handler: (c) => {
      const { ip } = extractHeaderInfo(c);
      const remainingStr = c.res.headers.get("RateLimit-Reset") ?? "5";
      const remainingSeconds = parseInt(remainingStr, 10) || 5;
      const waitBucket = getRemainingBucket(remainingSeconds, windowMinutes);
      const waitText = getRetryAfterText(remainingSeconds);
      logger.warn(
        `Rate limit | Resource: ${resource}, IP: ${ip}, Wait: ${remainingSeconds}s`,
      );
      resourceRatelimit?.inc({
        resource,
        wait: waitBucket,
      });
      return buildResponse(c, remainingSeconds, waitText);
    },
  });
}

export function getDisplayRateLimitName() {
  return `⏱️${ENV.DISPLAY_NAME}\nRate Limit`;
}
