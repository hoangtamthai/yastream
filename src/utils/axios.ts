import axios, {
  AxiosError,
  AxiosInstance,
  AxiosProxyConfig,
  AxiosRequestConfig,
  HttpStatusCode,
  RawAxiosRequestHeaders,
} from "axios";
import EventEmitter from "events";
import https from "https";
import { decryptString } from "../source/onetouchtv-crypto.js";
import { FlareSolverrCookie, getFlareSolverr } from "./browser/flaresolverr.js";
import { cache, TTL_MS } from "./cache.js";
import {
  DECRYPTIT_HOST,
  DECRYPTIT_ORIGIN,
  FILECRYPT_HOST,
  FILECRYPT_ORIGIN,
  GOFILE_API_HOST,
  GOFILE_HOST,
  GOFILE_ORIGIN,
  MKVDRAMA_HOST,
  MKVDRAMA_ORIGIN,
  ONETOUCHTV_ORIGIN,
  TMDB_HOST,
  VIEWCRATE_HOST,
  VIEWCRATE_ORIGIN,
} from "./constant.js";
import { ENV } from "./env.js";
import { FlareSolverrError, RateLimitError } from "./error.js";
import { formatError, Logger, sanitizeUrl } from "./logger.js";
import { getWebshareProxyConfig } from "./proxy/webshare.js";
import { matchesAnyHost, matchesHost } from "./url-validation.js";

EventEmitter.defaultMaxListeners = 23;
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 20,
  maxFreeSockets: 10,
  timeout: 60000,
});

function createClient(
  headers: Record<string, string> = {},
  proxy?: AxiosProxyConfig,
): AxiosInstance {
  const axiosConfig: AxiosRequestConfig = {
    httpsAgent,
    headers,
  };
  if (proxy) axiosConfig.proxy = proxy;
  return axios.create(axiosConfig);
}

const defaultClient = createClient({
  "User-Agent": ENV.USER_AGENT,
  Accept: "application/json",
  "Accept-Language": "en-US,en;q=0.5",
  "Accept-Encoding": "gzip, deflate",
  Connection: "keep-alive",
  "Upgrade-Insecure-Requests": "1",
});

const tmdbClient = createClient({
  "User-Agent": ENV.USER_AGENT,
  Accept: "application/json",
});

const viewcrateClient = createClient({
  "User-Agent": ENV.USER_AGENT,
  Accept: "text/html",
  Origin: VIEWCRATE_ORIGIN,
  Referer: VIEWCRATE_ORIGIN,
});

const filecryptClient = createClient({
  "User-Agent": ENV.USER_AGENT,
  Accept: "text/html",
  Origin: FILECRYPT_ORIGIN,
  Referer: FILECRYPT_ORIGIN,
});

const decryptitClient = createClient({
  "User-Agent": ENV.USER_AGENT,
  Accept: "application/json, text/javascript, */*",
  "Accept-Language": "en-US,en;q=0.5",
  "X-Requested-With": "XMLHttpRequest",
  Host: DECRYPTIT_HOST,
  Origin: DECRYPTIT_ORIGIN,
  Connection: "keep-alive",
  Referer: `${DECRYPTIT_ORIGIN}/`,
});

const gofileClient = createClient({
  "User-Agent": ENV.USER_AGENT,
  Accept: "application/json",
  Origin: GOFILE_ORIGIN,
  Connection: "keep-alive",
  Referer: `${GOFILE_ORIGIN}/`,
  Authorization: `Bearer ${ENV.GOFILE_TOKEN}`,
  "X-Website-Token":
    "4d3b34b24ce25cd943a73caf8c59f29d65a61ec11370f3630d53bc2dd37e42e9",
});

const kisskhClient = createClient(
  {
    "User-Agent": ENV.USER_AGENT,
    Accept: "application/json",
  },
  getWebshareProxyConfig(),
);

const onetouchtvHost = Buffer.from("YXBpMy5kZXZjb3JwLm1l=", "base64").toString(
  "utf-8",
);
const onetouchtvClient = createClient(
  {
    "User-Agent": ENV.USER_AGENT,
    Accept: "*/*",
    Origin: ONETOUCHTV_ORIGIN,
    Referer: ONETOUCHTV_ORIGIN,
  },
  getWebshareProxyConfig(),
);
onetouchtvClient.interceptors.response.use((response) => {
  response.data = decryptString(response.data);
  return response;
});

const mkvdramaClient = createClient(
  {
    "User-Agent": ENV.USER_AGENT,
    Accept: "text/html",
    Origin: MKVDRAMA_ORIGIN,
    Referer: MKVDRAMA_ORIGIN,
  },
  getWebshareProxyConfig(),
);

const KISSKH_HOSTS = ENV.KISSKH_URLS.map((url) => new URL(url).hostname);
const GOFILE_HOSTS = [GOFILE_HOST, GOFILE_API_HOST];

function getClient(url: string) {
  switch (true) {
    case matchesAnyHost(url, KISSKH_HOSTS):
      return kisskhClient;
    case matchesHost(url, onetouchtvHost):
      return onetouchtvClient;
    case matchesHost(url, TMDB_HOST):
      return tmdbClient;
    case matchesHost(url, MKVDRAMA_HOST):
      return mkvdramaClient;
    case matchesHost(url, VIEWCRATE_HOST):
      return viewcrateClient;
    case matchesHost(url, FILECRYPT_HOST):
      return filecryptClient;
    case matchesHost(url, DECRYPTIT_HOST):
      return decryptitClient;
    case matchesAnyHost(url, GOFILE_HOSTS):
      return gofileClient;
    default:
      return defaultClient;
  }
}

const cacheClients = new Set<AxiosInstance>([
  tmdbClient,
  viewcrateClient,
  filecryptClient,
  decryptitClient,
  kisskhClient,
  onetouchtvClient,
  mkvdramaClient,
]);

const logger = new Logger("AXIOS");

let kisskhCookiePromise: Promise<{
  cookies: FlareSolverrCookie[] | null;
  userAgent: string | null;
}> | null = null;

async function getKisskhSessionHeaders(
  url: string,
): Promise<{ cookies: FlareSolverrCookie[] | null; userAgent: string | null }> {
  const cookies: FlareSolverrCookie[] | null = cache.get("kisskh:cookies");
  const userAgent: string | null = cache.get("kisskh:userAgent");
  if (!ENV.KISSKH_USE_FLARESOLVERR || cookies !== null) {
    return { cookies, userAgent };
  }
  if (!kisskhCookiePromise) {
    kisskhCookiePromise = (async () => {
      try {
        const response = await getFlareSolverr(url, "kisskh", 3);
        if (!response?.solution?.response) {
          throw new FlareSolverrError("No response from flaresolverr");
        }
        const nextCookies = response.solution.cookies ?? null;
        const nextUa = response.solution.userAgent ?? null;
        if (nextCookies) {
          cache.set("kisskh:cookies", nextCookies, TTL_MS.stream);
        }
        if (nextUa) {
          cache.set("kisskh:userAgent", nextUa, TTL_MS.stream);
        }
        return { cookies: nextCookies, userAgent: nextUa };
      } finally {
        kisskhCookiePromise = null;
      }
    })();
  }
  return kisskhCookiePromise;
}

interface RetryResult<T> {
  ok: true;
  value: T;
}
interface RetryFailure {
  ok: false;
  lastError: unknown;
  isRateLimit: boolean;
}

async function executeWithRetry<T>(
  label: string,
  url: string,
  fn: (signal: AbortSignal) => Promise<T>,
  isRateLimitError: (status?: number) => boolean,
): Promise<RetryResult<T> | RetryFailure> {
  let attempt = 0;
  let lastError: unknown;
  let isRateLimit = false;
  const startTime = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ENV.RETRY_TIMEOUT_MS);

  try {
    while (true) {
      attempt++;
      try {
        const value = await fn(controller.signal);
        return { ok: true, value };
      } catch (error) {
        lastError = error;
        const status =
          error instanceof AxiosError ? error.response?.status : undefined;
        isRateLimit = isRateLimitError(status);
        if (!isRateLimit) break;

        const delay = ENV.RETRY_DELAY_MS * attempt;
        const retryAfter = delay + Math.random() * ENV.RETRY_JITTER_MS;
        const elapsed = Date.now() - startTime;
        if (elapsed + retryAfter >= ENV.RETRY_TIMEOUT_MS) {
          logger.debug(
            `Max timeout ${ENV.RETRY_TIMEOUT_MS}ms reached | ${sanitizeUrl(url)}`,
          );
          break;
        }
        logger.debug(`Retry ${attempt} ${label} | ${sanitizeUrl(url)}`);
        await new Promise((r) => setTimeout(r, retryAfter));
      }
    }
  } finally {
    clearTimeout(timeoutId);
  }

  return { ok: false, lastError, isRateLimit };
}

function buildUrlCacheKey(
  prefix: string,
  url: string,
  params?: AxiosRequestConfig["params"],
): string {
  if (!params) return `${prefix}:${url}`;
  const serialized =
    params instanceof URLSearchParams
      ? params.toString()
      : new URLSearchParams(params as Record<string, string>).toString();
  return serialized ? `${prefix}:${url}?${serialized}` : `${prefix}:${url}`;
}

function logHttpFailure(
  method: "GET" | "HEAD" | "POST",
  url: string,
  error: unknown,
) {
  const safeUrl = sanitizeUrl(url);
  const reason = formatError(error);
  const status =
    error instanceof AxiosError ? error.response?.status : undefined;
  const code = error instanceof AxiosError ? error.code : undefined;

  if (method === "HEAD") {
    // 4xx on optional poster HEAD probes (e.g. missing RPDB/ERDB poster) is routine
    if (status !== undefined && status >= 400 && status < 500) {
      logger.debug(`HEAD ${reason} | ${safeUrl}`);
      return;
    }
    if (code === "ERR_CANCELED" || code === "ECONNABORTED") {
      logger.warn(`HEAD ${reason} | ${safeUrl}`);
      return;
    }
    logger.warn(`Fail HEAD | ${safeUrl} | ${reason}`);
    return;
  }

  if (status === HttpStatusCode.NotFound) {
    logger.debug(`${method} ${reason} | ${safeUrl}`);
    return;
  }
  if (
    code === "ERR_CANCELED" ||
    code === "ECONNABORTED" ||
    (status !== undefined && status >= 400 && status < 500)
  ) {
    logger.warn(`${method} ${reason} | ${safeUrl}`);
    return;
  }
  logger.error(`Fail ${method} | ${safeUrl} | ${reason}`);
}

export async function axiosGet<T>(
  url: string,
  config?: AxiosRequestConfig,
  cacheMs: number = 2 * 60 * 60 * 1000,
): Promise<T | null> {
  const urlKey = buildUrlCacheKey("url", url, config?.params);
  const cacheData = cache.get(urlKey);
  if (cacheData !== null) return cacheData;

  const http = getClient(url);
  const result = await executeWithRetry(
    "GET",
    url,
    async (signal) => {
      const headers: RawAxiosRequestHeaders = { ...config?.headers };
      if (http === kisskhClient) {
        const { cookies, userAgent } = await getKisskhSessionHeaders(url);
        if (cookies) {
          headers.Cookie = cookies
            .map((c) => `${c.name}=${c.value}`)
            .join("; ");
        }
        if (userAgent) {
          headers["User-Agent"] = userAgent;
        }
      }
      const response = await http.get(url, {
        timeout: 10000,
        ...config,
        headers,
        signal,
      });
      return response.data as T;
    },
    (status) =>
      status === HttpStatusCode.TooManyRequests ||
      status === HttpStatusCode.UnavailableForLegalReasons ||
      status === HttpStatusCode.Forbidden,
  );

  if (result.ok) {
    if (cacheClients.has(http)) {
      cache.set(urlKey, result.value, cacheMs);
    }
    return result.value;
  }

  if (result.isRateLimit) {
    throw new RateLimitError(sanitizeUrl(url));
  }
  logHttpFailure("GET", url, result.lastError);
  return null;
}

export async function axiosHead(
  url: string,
  config?: AxiosRequestConfig,
): Promise<boolean> {
  const urlKey = `head:url:${url}`;
  const cacheData = cache.get(urlKey);
  if (cacheData !== null) return cacheData;

  const result = await executeWithRetry(
    "HEAD",
    url,
    async (signal) => {
      await defaultClient.head(url, { timeout: 10000, ...config, signal });
      return true;
    },
    (status) => status === HttpStatusCode.TooManyRequests,
  );

  if (result.ok) {
    cache.set(urlKey, true, 24 * 60 * 60 * 1000);
    return true;
  }

  logHttpFailure("HEAD", url, result.lastError);
  cache.set(urlKey, false, 4 * 60 * 60 * 1000);
  return false;
}

export async function axiosPost<T>(
  url: string,
  postData?: string,
  config?: AxiosRequestConfig,
  cacheMs: number = 2 * 60 * 60 * 1000,
): Promise<T | null> {
  const urlKey = `post:${url}:${postData ?? ""}`;
  const cacheData = cache.get(urlKey);
  if (cacheData !== null) return cacheData;

  const http = getClient(url);
  const result = await executeWithRetry(
    "POST",
    url,
    async (signal) => {
      const response = await http.post(url, postData, {
        timeout: 10000,
        ...config,
        signal,
      });
      return response.data as T;
    },
    (status) => status === HttpStatusCode.TooManyRequests,
  );

  if (result.ok) {
    if (cacheClients.has(http)) {
      cache.set(urlKey, result.value, cacheMs);
    }
    return result.value;
  }

  if (result.isRateLimit) {
    throw new RateLimitError(sanitizeUrl(url));
  }
  logHttpFailure("POST", url, result.lastError);
  return null;
}
