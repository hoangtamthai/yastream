import { isIP } from "node:net";
import type { Context, MiddlewareHandler } from "hono";
import { resourceRatelimit } from "../analytic/prometheus.js";
import { ENV } from "../env.js";
import { Logger } from "../logger.js";

export interface RouteLimiterConfig {
  route: string;
  limiter: MiddlewareHandler;
}

const MAX_TRACKED_CLIENTS = 100_000;

function getSocketRemoteIp(c: Context): string {
  const raw = (c.env as { remoteIp?: string } | undefined)?.remoteIp?.trim();
  if (raw && isIP(raw) !== 0) return raw;
  return "";
}

export function extractHeaderInfo(c: Context) {
  const socketIp = getSocketRemoteIp(c);
  let ip = socketIp || "unknown";

  if (ENV.TRUST_PROXY === "cloudflare") {
    const cfIp = c.req.header("cf-connecting-ip")?.trim();
    if (cfIp && isIP(cfIp) !== 0) {
      ip = cfIp;
    }
  } else if (ENV.TRUST_PROXY === "xff") {
    const xffHeader = c.req.header("x-forwarded-for");
    if (xffHeader) {
      const parts = xffHeader.split(",");
      for (let i = parts.length - 1; i >= 0; i--) {
        const candidate = parts[i]?.trim();
        if (candidate && isIP(candidate) !== 0) {
          ip = candidate;
          break;
        }
      }
    }
  }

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

function buildRateLimitedResponse(
  c: Context,
  resource: string,
  ip: string,
  remainingSeconds: number,
  windowMinutes: number,
  logger: Logger,
  buildResponse: CreateRateLimiterOptions["buildResponse"],
): Response {
  const waitBucket = getRemainingBucket(remainingSeconds, windowMinutes);
  const waitText = getRetryAfterText(remainingSeconds);
  logger.warn(
    `Rate limit | Resource: ${resource}, IP: ${ip}, Wait: ${remainingSeconds}s`,
  );
  resourceRatelimit?.inc({
    resource,
    wait: waitBucket,
  });
  c.header("Retry-After", remainingSeconds.toString());
  const res = buildResponse(c, remainingSeconds, waitText);
  if (!res.headers.has("Retry-After")) {
    try {
      res.headers.set("Retry-After", remainingSeconds.toString());
    } catch {
      const headers = new Headers(res.headers);
      headers.set("Retry-After", remainingSeconds.toString());
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
  }
  return res;
}

export function createResourceLimiter({
  resource,
  windowMinutes,
  limit,
  logger,
  buildResponse,
}: CreateRateLimiterOptions): MiddlewareHandler {
  const windowMs = Math.max(1, windowMinutes) * 60 * 1000;
  const clients = new Map<string, { count: number; resetAt: number }>();

  const sweepTimer = setInterval(
    () => {
      const now = Date.now();
      for (const [key, entry] of clients) {
        if (entry.resetAt <= now) {
          clients.delete(key);
        }
      }
    },
    Math.min(windowMs, 60_000),
  );
  sweepTimer.unref?.();

  return async function rateLimitMiddleware(c, next) {
    const { ip } = extractHeaderInfo(c);
    const now = Date.now();
    const existing = clients.get(ip);

    if (!existing || existing.resetAt <= now) {
      clients.delete(ip);
      if (clients.size >= MAX_TRACKED_CLIENTS) {
        const oldestKey = clients.keys().next().value;
        if (oldestKey !== undefined) clients.delete(oldestKey);
      }
      clients.set(ip, { count: 1, resetAt: now + windowMs });
      if (limit > 0) {
        await next();
        return;
      }
      const remainingSeconds = Math.max(1, Math.ceil(windowMs / 1000));
      return buildRateLimitedResponse(
        c,
        resource,
        ip,
        remainingSeconds,
        windowMinutes,
        logger,
        buildResponse,
      );
    }

    clients.delete(ip);
    clients.set(ip, existing);

    if (existing.count >= limit) {
      const remainingSeconds = Math.max(
        1,
        Math.ceil((existing.resetAt - now) / 1000),
      );
      return buildRateLimitedResponse(
        c,
        resource,
        ip,
        remainingSeconds,
        windowMinutes,
        logger,
        buildResponse,
      );
    }

    existing.count++;
    await next();
    return;
  };
}

export function getDisplayRateLimitName() {
  return `⏱️${ENV.DISPLAY_NAME}\nRate Limit`;
}
