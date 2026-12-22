import { cache, TTL_MS } from "../cache.js";
import { createSemaphore, createSingleflight } from "../concurrency.js";
import { hashSHA256 } from "../crypto.js";
import { operationSignal, recordFailure, timeRemaining } from "../operation.js";
import { ENV } from "../env.js";
import { FlareSolverrError } from "../error.js";
import { formatError, Logger, sanitizeUrl } from "../logger.js";

export type CMD =
  "request.get" | "request.post" | "sessions.create" | "sessions.destroy";

export type CookieSameSite = "Strict" | "Lax" | "None";
export type CookiePriority = "Low" | "Medium" | "High";

export interface FlareSolverrResponse {
  status: "ok" | "error";
  message?: string;
  solution?: {
    url: string;
    status: number;
    response: string;
    cookies: FlareSolverrCookie[];
    userAgent: string;
  };
  session?: string;
  sessions?: string[];
}

export interface FlareSolverrCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: CookieSameSite;
  expiry?: number;
  priority?: CookiePriority;
}

export interface RequestPayload {
  cmd: CMD;
  url?: string;
  session?: string;
  maxTimeout?: number;
  waitInSeconds?: number;
  disableMedia?: boolean;
  postData?: string;
}

const logger = new Logger("FLARESOLVERR");
const MAX_TIMEOUT = ENV.FLARESOLVERR_MAX_TIMEOUT;
const WAIT_IN_SECONDS = ENV.FLARESOLVERR_WAIT_IN_SECONDS;
const sessionSemaphores = new Map<string, ReturnType<typeof createSemaphore>>();
const flareSingleflight = createSingleflight();

function getSessionSemaphore(session?: string) {
  const key = session || "__default__";
  let sem = sessionSemaphores.get(key);
  if (!sem) {
    sem = createSemaphore(1);
    sessionSemaphores.set(key, sem);
  }
  return sem;
}

async function requestFlareSolverr(
  cmd: "request.get" | "request.post",
  url: string,
  session: string,
  waitInSeconds: number,
  postData?: string,
): Promise<FlareSolverrResponse | null> {
  const cacheKey = `flaresolverr:${cmd}:${session}:${url}:${hashSHA256(postData ?? "")}`;
  const cached = cache.get(cacheKey) as FlareSolverrResponse | null;
  if (cached) return cached;

  const exec = async () => {
    try {
      const payload: RequestPayload = {
        cmd,
        url,
        session,
        maxTimeout: Math.min(MAX_TIMEOUT, timeRemaining()),
        waitInSeconds,
        disableMedia: true,
      };
      if (postData !== undefined) {
        payload.postData = postData;
      }
      const result = await sendFlareSolverr(payload);
      const status = result.solution?.status ?? 0;
      if (!result.solution?.response || status < 200 || status >= 300) {
        recordFailure(
          status === 429
            ? "limited"
            : status < 500 && status > 0
              ? "unavailable"
              : "failed",
        );
        return null;
      }

      cache.set(cacheKey, result, TTL_MS.stream);
      return result;
    } catch (error) {
      recordFailure(operationSignal()?.aborted ? "timeout" : "failed");
      logger.error(
        `FlareSolverr request failed | ${sanitizeUrl(url)} | ${formatError(error)}`,
      );
      return null;
    }
  };

  if (cmd === "request.get" && !operationSignal()) {
    return flareSingleflight(cacheKey, exec);
  }
  return exec();
}

export function getFlareSolverr(
  url: string,
  session: string,
  waitInSeconds = WAIT_IN_SECONDS,
): Promise<FlareSolverrResponse | null> {
  return requestFlareSolverr("request.get", url, session, waitInSeconds);
}

export function postFlareSolverr(
  url: string,
  session: string,
  waitInSeconds = WAIT_IN_SECONDS,
  postData = "",
): Promise<FlareSolverrResponse | null> {
  return requestFlareSolverr(
    "request.post",
    url,
    session,
    waitInSeconds,
    postData,
  );
}

export async function sendFlareSolverr(
  payload: RequestPayload,
): Promise<FlareSolverrResponse> {
  if (!ENV.FLARESOLVERR_URL) {
    throw new FlareSolverrError("FlareSolverr not available");
  }

  const sem = getSessionSemaphore(payload.session);
  return sem(async () => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (ENV.FLARESOLVERR_AUTH_HEADER) {
      headers.Authorization = ENV.FLARESOLVERR_AUTH_HEADER;
    }
    const timeoutMs = (payload.maxTimeout ?? MAX_TIMEOUT) + 15000;
    const res = await fetch(ENV.FLARESOLVERR_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: operationSignal(AbortSignal.timeout(timeoutMs))!,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new FlareSolverrError(`HTTP ${res.status} from FlareSolverr`);
    }
    const data = (await res.json()) as FlareSolverrResponse;
    if (data.status !== "ok") {
      throw new FlareSolverrError(`Request failed: ${data.message}`);
    }
    return data;
  }, operationSignal());
}
