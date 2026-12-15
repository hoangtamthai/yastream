import axios, { AxiosInstance } from "axios";
import { CookiePriority, CookieSameSite } from "puppeteer";
import { cache, TTL_MS } from "../cache.js";
import { ENV } from "../env.js";
import { FlareSolverrError } from "../error.js";
import { formatError, Logger, sanitizeUrl } from "../logger.js";

export type CMD =
  | "request.get"
  | "request.post"
  | "sessions.create"
  | "sessions.destroy";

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
let client: AxiosInstance | null = null;
const MAX_TIMEOUT = ENV.FLARESOLVERR_MAX_TIMEOUT;
const WAIT_IN_SECONDS = ENV.FLARESOLVERR_WAIT_IN_SECONDS;

async function requestFlareSolverr(
  cmd: "request.get" | "request.post",
  url: string,
  session: string,
  waitInSeconds: number,
  postData?: string,
): Promise<FlareSolverrResponse | null> {
  try {
    const cacheKey = `flaresolverr:${cmd}:${session}:${url}:${postData ?? ""}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const payload: RequestPayload = {
      cmd,
      url,
      session,
      maxTimeout: MAX_TIMEOUT,
      waitInSeconds,
      disableMedia: true,
    };
    if (postData !== undefined) {
      payload.postData = postData;
    }
    const result = await sendFlareSolverr(payload);
    if (!result.solution?.response) return null;

    cache.set(cacheKey, result, TTL_MS.stream);
    return result;
  } catch (error) {
    logger.error(
      `FlareSolverr request failed | ${sanitizeUrl(url)} | ${formatError(error)}`,
    );
    return null;
  }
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
  const c = getClient();
  if (!c) throw new FlareSolverrError("FlareSolverr not available");

  const res = await c.post<FlareSolverrResponse>("", payload);
  if (res.data.status !== "ok") {
    throw new FlareSolverrError(`Request failed: ${res.data.message}`);
  }
  return res.data;
}

function getClient(): AxiosInstance | null {
  if (!ENV.FLARESOLVERR_URL) return null;
  if (!client) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (ENV.FLARESOLVERR_AUTH_HEADER) {
      headers.Authorization = ENV.FLARESOLVERR_AUTH_HEADER;
    }
    client = axios.create({
      baseURL: ENV.FLARESOLVERR_URL,
      headers,
      timeout: MAX_TIMEOUT,
    });
  }
  return client;
}
