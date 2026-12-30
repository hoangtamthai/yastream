import { ENV } from "../env.js";

interface UmamiTrackPayload {
  url: string;
  ip?: string;
  country?: string;
  origin?: string;
  userAgent?: string;
}

const umamiEndpoint =
  ENV.UMAMI_ENABLED && ENV.UMAMI_URL && ENV.UMAMI_WEBSITE_ID
    ? `${ENV.UMAMI_URL.replace(/\/+$/, "")}/api/send`
    : null;

export const umami = umamiEndpoint
  ? {
      async track(payload: UmamiTrackPayload): Promise<void> {
        let hostname = ENV.DOMAIN;
        try {
          hostname = new URL(payload.url).hostname || ENV.DOMAIN;
        } catch {
          // keep ENV.DOMAIN fallback
        }
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "User-Agent": payload.userAgent || ENV.USER_AGENT,
        };
        if (payload.ip && payload.ip !== "unknown") {
          headers["X-Forwarded-For"] = payload.ip;
        }
        const res = await fetch(umamiEndpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            type: "event",
            payload: {
              website: ENV.UMAMI_WEBSITE_ID,
              hostname,
              url: payload.url,
              referrer: payload.origin || "",
              language: "en-US",
              ...(payload.country ? { country: payload.country } : {}),
            },
          }),
          signal: AbortSignal.timeout(5000),
        });
        await res.body?.cancel();
      },
    }
  : null;
