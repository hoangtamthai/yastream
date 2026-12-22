import axios, {
  AxiosError,
  AxiosInstance,
  AxiosProxyConfig,
  AxiosRequestConfig,
  HttpStatusCode,
  RawAxiosRequestHeaders,
} from "axios";
import http from "node:http";
import https from "node:https";
import { decryptString } from "../source/onetouchtv-crypto.js";
import { FlareSolverrCookie, getFlareSolverr } from "./browser/flaresolverr.js";
import { metrics } from "./analytic/prometheus.js";
import { cache, cacheEvent, TTL_MS } from "./cache.js";
import { createSemaphore, createSingleflight } from "./concurrency.js";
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
import { hashSHA256 } from "./crypto.js";
import { ENV } from "./env.js";
import { FlareSolverrError, RateLimitError } from "./error.js";
import { formatError, Logger, sanitizeUrl } from "./logger.js";
import {
  currentOperation,
  limitValidity,
  operationSignal,
  recordFailure,
  timeRemaining,
} from "./operation.js";
import { getWebshareProxyConfig } from "./proxy/webshare.js";
import { matchesAnyHost, matchesHost } from "./url-validation.js";

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 20,
  maxFreeSockets: 10,
  timeout: 60000,
});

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
    httpAgent,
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
  "Accept-Encoding": "gzip, deflate, br, zstd",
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
  Origin: DECRYPTIT_ORIGIN,
  Connection: "keep-alive",
  Referer: `${DECRYPTIT_ORIGIN}/`,
});

const gofileHeaders: Record<string, string> = {
  "User-Agent": ENV.USER_AGENT,
  Accept: "application/json",
  Origin: GOFILE_ORIGIN,
  Connection: "keep-alive",
  Referer: `${GOFILE_ORIGIN}/`,
  "X-Website-Token":
    "4d3b34b24ce25cd943a73caf8c59f29d65a61ec11370f3630d53bc2dd37e42e9",
};
if (ENV.GOFILE_TOKEN) {
  gofileHeaders.Authorization = `Bearer ${ENV.GOFILE_TOKEN}`;
}
const gofileClient = createClient(gofileHeaders);

const kisskhClient = createClient(
  {
    "User-Agent": ENV.USER_AGENT,
    Accept: "application/json",
  },
  getWebshareProxyConfig(),
);

const onetouchtvHost = Buffer.from("YXBpMy5kZXZjb3JwLm1l", "base64").toString(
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
  if (typeof response.data === "string" && response.data.length > 0) {
    response.data = decryptString(response.data);
  }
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
  let hostname = "";
  let pathname = "";
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    pathname = parsed.pathname;
  } catch {
    return defaultClient;
  }

  switch (true) {
    case matchesAnyHost(hostname, KISSKH_HOSTS):
      return kisskhClient;
    case matchesHost(hostname, onetouchtvHost):
      return onetouchtvClient;
    case matchesHost(hostname, TMDB_HOST):
    case ENV.PROXY_TMDB &&
      pathname.startsWith("/") &&
      matchesHost(pathname.slice(1), TMDB_HOST):
      return tmdbClient;
    case matchesHost(hostname, MKVDRAMA_HOST):
      return mkvdramaClient;
    case matchesHost(hostname, VIEWCRATE_HOST):
      return viewcrateClient;
    case matchesHost(hostname, FILECRYPT_HOST):
      return filecryptClient;
    case matchesHost(hostname, DECRYPTIT_HOST):
      return decryptitClient;
    case matchesAnyHost(hostname, GOFILE_HOSTS):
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
const share = createSingleflight((key) => cacheEvent(key, "shared"));
const tmdbSlots = createSemaphore(ENV.TMDB_CONCURRENCY, 128);
let tmdbPausedUntil = 0;
const services = new Map([
  [tmdbClient, "tmdb"],
  [kisskhClient, "kisskh"],
  [onetouchtvClient, "onetouchtv"],
  [mkvdramaClient, "mkvdrama"],
  [viewcrateClient, "viewcrate"],
  [filecryptClient, "filecrypt"],
  [decryptitClient, "decryptit"],
  [gofileClient, "gofile"],
]);

function operationName(url: string, method: string) {
  if (method !== "GET") return method;
  if (url.includes("/external_ids")) return "external_ids";
  if (url.includes("/changes")) return "changes";
  if (url.includes("/search/")) return "search";
  if (url.includes("/find/")) return "find";
  if (url.includes("/configuration")) return "configuration";
  return url.includes("append_to_response") ? "full" : "basic";
}

function requestKey(
  method: string,
  url: string,
  config?: AxiosRequestConfig,
  body?: string,
) {
  const fullUrl = buildUrlCacheKey(method, url, config?.params);
  return `${method}:${hashSHA256(
    JSON.stringify([
      fullUrl,
      config?.headers,
      config?.auth,
      config?.responseType,
      config?.maxRedirects,
      config?.maxContentLength,
      body,
    ]),
  )}`;
}

function requestTimeout(config: AxiosRequestConfig | undefined) {
  return Math.max(1, Math.min(config?.timeout || 10_000, timeRemaining()));
}

interface KisskhSession {
  cookies: FlareSolverrCookie[] | null;
  userAgent: string | null;
}

const KISSKH_SESSION_CACHE_KEY = "kisskh:session";
const cookieOnce = createSingleflight();

export function clearKisskhSession() {
  cache.delete(KISSKH_SESSION_CACHE_KEY);
}

async function getKisskhSessionHeaders(url: string): Promise<KisskhSession> {
  const cached = cache.get(KISSKH_SESSION_CACHE_KEY) as KisskhSession | null;
  if (
    !ENV.KISSKH_USE_FLARESOLVERR ||
    (cached?.cookies && cached.cookies.length > 0)
  ) {
    return cached ?? { cookies: null, userAgent: null };
  }
  const load = async () => {
    const response = await getFlareSolverr(url, "kisskh", 3);
    if (!response?.solution?.response) {
      throw new FlareSolverrError("No response from flaresolverr");
    }
    const nextCookies = response.solution.cookies ?? null;
    const nextUa = response.solution.userAgent ?? null;
    const session: KisskhSession = {
      cookies: nextCookies,
      userAgent: nextUa,
    };
    if (nextCookies && nextCookies.length > 0) {
      cache.set(KISSKH_SESSION_CACHE_KEY, session, TTL_MS.stream);
    }
    return session;
  };
  return operationSignal()
    ? load()
    : cookieOnce(KISSKH_SESSION_CACHE_KEY, load);
}

function parseRetryAfterMs(error: unknown): number | null {
  if (!(error instanceof AxiosError)) return null;
  const raw = error.response?.headers?.["retry-after"];
  if (typeof raw !== "string") return null;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

async function abortableSleep(
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (ms <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface RetryResult<T> {
  ok: true;
  value: T;
}
interface RetryFailure {
  ok: false;
  cancelled: boolean;
  timedOut: boolean;
  lastError: unknown;
  isRateLimit: boolean;
}

async function executeWithRetry<T>(
  label: string,
  url: string,
  fn: (signal: AbortSignal, attempt: number) => Promise<T>,
  shouldRetryStatus: (
    status?: number,
    attempt?: number,
  ) => {
    retry: boolean;
    isRateLimit: boolean;
    onBeforeRetry?: () => void;
  },
  budgetMs: number,
  callerSignal?: AbortSignal,
): Promise<RetryResult<T> | RetryFailure> {
  let attempt = 0;
  let lastError: unknown;
  let isRateLimit = false;
  const startTime = performance.now();
  const client = getClient(url);
  const service = services.get(client) ?? "other";
  const operation = client === tmdbClient ? operationName(url, label) : label;
  const remaining = timeRemaining();
  if (Number.isFinite(remaining)) {
    budgetMs = Math.min(budgetMs, ENV.RETRY_TIMEOUT_MS, remaining);
  }
  callerSignal = operationSignal(callerSignal);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), budgetMs);
  const combinedSignal = callerSignal
    ? AbortSignal.any([controller.signal, callerSignal])
    : controller.signal;

  try {
    while (
      !combinedSignal.aborted &&
      performance.now() - startTime < budgetMs
    ) {
      attempt++;
      const send = async () => {
        if (client === tmdbClient && tmdbPausedUntil > Date.now()) {
          throw new RateLimitError("TMDB cooling down");
        }
        try {
          const value = await fn(combinedSignal, attempt);
          metrics.upstream?.inc({ service, operation, outcome: "ok" });
          return value;
        } catch (error) {
          const status =
            error instanceof AxiosError ? error.response?.status : undefined;
          metrics.upstream?.inc({
            service,
            operation,
            outcome:
              status === 429
                ? "limited"
                : combinedSignal.aborted
                  ? "cancelled"
                  : "failed",
          });
          if (client === tmdbClient && status === 429) {
            tmdbPausedUntil = Math.max(
              tmdbPausedUntil,
              Date.now() +
                Math.max(250, parseRetryAfterMs(error) ?? ENV.RETRY_DELAY_MS),
            );
          }
          throw error;
        }
      };
      try {
        const value =
          client === tmdbClient
            ? await tmdbSlots(
                send,
                combinedSignal,
                currentOperation()?.background,
              )
            : await send();
        return { ok: true, value };
      } catch (error) {
        lastError = error;
        if (error instanceof RateLimitError) {
          isRateLimit = true;
          break;
        }
        const status =
          error instanceof AxiosError ? error.response?.status : undefined;
        const decision = shouldRetryStatus(status, attempt);
        isRateLimit = decision.isRateLimit;
        if (!decision.retry || (isRateLimit && currentOperation()?.background))
          break;

        decision.onBeforeRetry?.();
        const headerDelay = parseRetryAfterMs(error);
        const backoff =
          ENV.RETRY_DELAY_MS * attempt + Math.random() * ENV.RETRY_JITTER_MS;
        const retryAfter =
          headerDelay !== null ? Math.max(headerDelay, 250) : backoff;
        const elapsed = performance.now() - startTime;
        if (elapsed + retryAfter >= budgetMs) {
          logger.debug(
            `Max timeout ${budgetMs}ms reached | ${sanitizeUrl(url)}`,
          );
          break;
        }
        logger.debug(`Retry ${attempt} ${label} | ${sanitizeUrl(url)}`);
        const slept = await abortableSleep(retryAfter, combinedSignal);
        if (!slept) break;
      }
    }
  } finally {
    clearTimeout(timeoutId);
  }

  return {
    ok: false,
    lastError,
    isRateLimit,
    cancelled: Boolean(callerSignal?.aborted && !controller.signal.aborted),
    timedOut:
      controller.signal.aborted || performance.now() - startTime >= budgetMs,
  };
}

function buildUrlCacheKey(
  prefix: string,
  url: string,
  params?: AxiosRequestConfig["params"],
): string {
  if (!params) return `${prefix}:${url}`;
  let searchParams: URLSearchParams;
  if (params instanceof URLSearchParams) {
    searchParams = new URLSearchParams(params);
  } else {
    searchParams = new URLSearchParams();
    for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
      if (v !== undefined && v !== null) {
        searchParams.set(k, String(v));
      }
    }
  }
  searchParams.sort();
  const serialized = searchParams.toString();
  if (!serialized) return `${prefix}:${url}`;
  const sep = url.includes("?") ? "&" : "?";
  return `${prefix}:${url}${sep}${serialized}`;
}

function reportFailure(result: RetryFailure) {
  // An operation deadline is recorded by its owner. A caller cancellation
  // alone says nothing about the health of the upstream service.
  if (result.cancelled) return recordFailure("cancelled");
  const error = result.lastError;
  const status =
    error instanceof AxiosError ? error.response?.status : undefined;
  if (status === 401 || status === 403) recordFailure("auth");
  else if (result.isRateLimit) recordFailure("limited");
  else if (
    result.timedOut ||
    (error instanceof AxiosError && error.code === "ECONNABORTED")
  )
    recordFailure("timeout");
  else if (status && status < 500) recordFailure("unavailable");
  else recordFailure("failed");
}

function logHttpFailure(
  method: "GET" | "HEAD" | "POST",
  url: string,
  error: unknown,
) {
  const status =
    error instanceof AxiosError ? error.response?.status : undefined;
  const code = error instanceof AxiosError ? error.code : undefined;

  if (method === "HEAD") {
    // 4xx on optional poster HEAD probes (e.g. missing RPDB/ERDB poster) is routine
    if (status !== undefined && status >= 400 && status < 500) {
      if (logger.isDebugEnabled()) {
        logger.debug(`HEAD ${formatError(error)} | ${sanitizeUrl(url)}`);
      }
      return;
    }
    if (code === "ERR_CANCELED" || code === "ECONNABORTED") {
      logger.warn(`HEAD ${formatError(error)} | ${sanitizeUrl(url)}`);
      return;
    }
    logger.warn(`Fail HEAD | ${sanitizeUrl(url)} | ${formatError(error)}`);
    return;
  }

  if (status === HttpStatusCode.NotFound) {
    if (logger.isDebugEnabled()) {
      logger.debug(`${method} ${formatError(error)} | ${sanitizeUrl(url)}`);
    }
    return;
  }
  if (
    code === "ERR_CANCELED" ||
    code === "ECONNABORTED" ||
    (status !== undefined && status >= 400 && status < 500)
  ) {
    logger.warn(`${method} ${formatError(error)} | ${sanitizeUrl(url)}`);
    return;
  }
  logger.error(`Fail ${method} | ${sanitizeUrl(url)} | ${formatError(error)}`);
}

export async function axiosGet<T>(
  url: string,
  config?: AxiosRequestConfig,
  cacheMs: number = 2 * 60 * 60 * 1000,
): Promise<T | null> {
  const http = getClient(url);
  const shouldCache = cacheClients.has(http) && cacheMs > 0;
  const urlKey = requestKey("url", url, config);
  if (shouldCache) {
    const cached = cache.getWithExpiry<T>(urlKey);
    if (cached) {
      limitValidity(cached.expiresAt);
      return cached.value;
    }
  }

  const execute = async () => {
    const reqTimeout = config?.timeout ?? 10000;
    const budgetMs = Math.max(ENV.RETRY_TIMEOUT_MS, reqTimeout);
    const callerSignal = config?.signal as AbortSignal | undefined;

    const result = await executeWithRetry(
      "GET",
      url,
      async (signal) => {
        const headers: RawAxiosRequestHeaders = { ...config?.headers };
        if (http === kisskhClient) {
          const { cookies, userAgent } = await getKisskhSessionHeaders(url);
          if (cookies && cookies.length > 0) {
            headers.Cookie = cookies
              .map((c) => `${c.name}=${c.value}`)
              .join("; ");
          }
          if (userAgent) {
            headers["User-Agent"] = userAgent;
          }
        }
        const response = await http.get(url, {
          ...config,
          timeout: requestTimeout(config),
          headers,
          signal,
        });
        return response.data as T;
      },
      (status, attempt) => {
        if (status === HttpStatusCode.TooManyRequests) {
          return { retry: true, isRateLimit: true };
        }
        if (
          status === HttpStatusCode.Forbidden &&
          http === kisskhClient &&
          ENV.KISSKH_USE_FLARESOLVERR &&
          attempt === 1
        ) {
          return {
            retry: true,
            isRateLimit: true,
            onBeforeRetry: clearKisskhSession,
          };
        }
        if (
          status === HttpStatusCode.Forbidden ||
          status === HttpStatusCode.UnavailableForLegalReasons
        ) {
          return { retry: false, isRateLimit: true };
        }
        return { retry: false, isRateLimit: false };
      },
      budgetMs,
      callerSignal,
    );
    if (result.ok && shouldCache) {
      cache.set(urlKey, result.value, cacheMs);
    }
    return result;
  };
  const result =
    operationSignal(config?.signal as AbortSignal | undefined) ||
    config?.beforeRedirect
      ? await execute()
      : await share(urlKey, execute);
  if (result.ok) {
    if (shouldCache) limitValidity(Date.now() + cacheMs);
    return result.value;
  }
  reportFailure(result);
  if (result.cancelled) return null;
  if (result.isRateLimit) throw new RateLimitError(sanitizeUrl(url));
  logHttpFailure("GET", url, result.lastError);
  return null;
}

export async function axiosHead(
  url: string,
  config?: AxiosRequestConfig,
): Promise<boolean> {
  // Hash URL so API keys in poster URLs never enter cache keys or eviction logs
  const urlKey = requestKey("head", url, config);
  const cacheData = cache.get(urlKey);
  if (cacheData !== null) return cacheData;

  const execute = async (): Promise<boolean> => {
    const reqTimeout = config?.timeout ?? 10000;
    const budgetMs = Math.max(ENV.RETRY_TIMEOUT_MS, reqTimeout);
    const callerSignal = config?.signal as AbortSignal | undefined;

    const result = await executeWithRetry(
      "HEAD",
      url,
      async (signal) => {
        await defaultClient.head(url, {
          ...config,
          timeout: requestTimeout(config),
          signal,
        });
        return true;
      },
      (status) => ({
        retry: status === HttpStatusCode.TooManyRequests,
        isRateLimit: status === HttpStatusCode.TooManyRequests,
      }),
      budgetMs,
      callerSignal,
    );

    if (result.ok) {
      cache.set(urlKey, true, 24 * 60 * 60 * 1000);
      return true;
    }

    if (result.cancelled || result.timedOut || result.isRateLimit) return false;
    logHttpFailure("HEAD", url, result.lastError);
    const status =
      result.lastError instanceof AxiosError
        ? result.lastError.response?.status
        : undefined;
    const negativeTtl =
      status === HttpStatusCode.NotFound || status === HttpStatusCode.Gone
        ? 4 * 60 * 60 * 1000
        : 60 * 1000;
    cache.set(urlKey, false, negativeTtl);
    return false;
  };

  if (config?.signal || operationSignal() || config?.beforeRedirect) {
    return execute();
  }
  return share(urlKey, execute);
}

export async function axiosPost<T>(
  url: string,
  postData?: string,
  config?: AxiosRequestConfig,
  cacheMs: number = 2 * 60 * 60 * 1000,
): Promise<T | null> {
  const http = getClient(url);
  const shouldCache = cacheClients.has(http) && cacheMs > 0;
  const urlKey = requestKey("post", url, config, postData);
  if (shouldCache) {
    const cached = cache.getWithExpiry<T>(urlKey);
    if (cached) {
      limitValidity(cached.expiresAt);
      return cached.value;
    }
  }

  const reqTimeout = config?.timeout ?? 10000;
  const budgetMs = Math.max(ENV.RETRY_TIMEOUT_MS, reqTimeout);
  const callerSignal = config?.signal as AbortSignal | undefined;

  const execute = () =>
    executeWithRetry(
      "POST",
      url,
      async (signal) => {
        const response = await http.post(url, postData, {
          ...config,
          timeout: requestTimeout(config),
          signal,
        });
        return response.data as T;
      },
      (status) => ({
        retry: status === HttpStatusCode.TooManyRequests,
        isRateLimit: status === HttpStatusCode.TooManyRequests,
      }),
      budgetMs,
      callerSignal,
    );

  // Only idempotent, already cacheable lookups can share a POST.
  const result =
    shouldCache && !operationSignal(callerSignal)
      ? await share(urlKey, execute)
      : await execute();
  if (result.ok) {
    if (shouldCache) {
      cache.set(urlKey, result.value, cacheMs);
      limitValidity(Date.now() + cacheMs);
    }
    return result.value;
  }

  reportFailure(result);
  if (result.cancelled) return null;
  if (result.isRateLimit) {
    throw new RateLimitError(sanitizeUrl(url));
  }
  logHttpFailure("POST", url, result.lastError);
  return null;
}
