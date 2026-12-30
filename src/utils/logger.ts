import { ENV } from "./env.js";

type LogLevel = "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "NONE";
const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  TRACE: 0,
  DEBUG: 1,
  INFO: 2,
  WARN: 3,
  ERROR: 4,
  NONE: 5,
};

const SENSITIVE_QUERY_KEYS = new Set([
  "tmdbkey",
  "api_password",
  "apikey",
  "api_key",
  "token",
  "kkey",
  "key",
  "password",
  "pass",
  "auth",
  "secret",
  "authorization",
  "access_token",
  "sig",
]);

const SENSITIVE_FALLBACK_QUERY_RE =
  /([?&](?:tmdbkey|api_password|apikey|api_key|token|kkey|key|password|pass|auth|secret|authorization|access_token|sig)=)([^&#\s]+)/gi;
const SENSITIVE_FALLBACK_CRED_RE = /(https?:\/\/)([^:@/\s]+(?::[^@/\s]+)?@)/gi;

// Valid PostgreSQL SQLSTATE codes (exclude POSIX codes like EPIPE/EPERM/EBADF)
const PG_SQLSTATE_REGEX = /^(?:[0-9]{2}|F0|HV|P0|XX)[0-9A-Z]{3}$/;

function sanitizeParsedHttpUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "[REDACTED]";
      parsed.password = "";
    }
    // Redact RPDB and Top Posters API key in path: /<apiKey>/...
    if (
      parsed.hostname === "api.ratingposterdb.com" ||
      parsed.hostname === "api.top-streaming.stream"
    ) {
      const segments = parsed.pathname.split("/");
      if (segments.length > 1 && segments[1]) {
        segments[1] = "[REDACTED]";
        parsed.pathname = segments.join("/");
      }
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(lowerKey)) {
        parsed.searchParams.set(key, "[REDACTED]");
      } else if (lowerKey === "d") {
        const nested = parsed.searchParams.get(key);
        if (nested && /^https?:\/\//i.test(nested)) {
          parsed.searchParams.set(key, sanitizeParsedHttpUrl(nested));
        }
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl
      .replace(SENSITIVE_FALLBACK_CRED_RE, "$1[REDACTED]@")
      .replace(SENSITIVE_FALLBACK_QUERY_RE, "$1[REDACTED]");
  }
}

/**
 * Redact API keys, passwords, and long tokens from URLs (including cache-key
 * prefixed URLs like `head:url:https://...`) before logging.
 */
export function sanitizeUrl(rawUrl: string): string {
  const httpIdx = rawUrl.search(/https?:\/\//i);
  if (httpIdx > 0) {
    const prefix = rawUrl.slice(0, httpIdx);
    const urlPart = rawUrl.slice(httpIdx);
    return `${prefix}${sanitizeParsedHttpUrl(urlPart)}`;
  }
  return sanitizeParsedHttpUrl(rawUrl);
}

interface PgLikeError {
  code?: string;
  constraint?: string;
  detail?: string;
  message?: string;
}

export function extractPgCause(error: unknown): PgLikeError | null {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === "object";
    depth++
  ) {
    const err = current as Record<string, unknown>;
    const rawCode =
      typeof err["code"] === "string" && PG_SQLSTATE_REGEX.test(err["code"])
        ? err["code"]
        : typeof err["errno"] === "string" &&
            PG_SQLSTATE_REGEX.test(err["errno"])
          ? err["errno"]
          : undefined;
    if (rawCode) {
      const pgErr: PgLikeError = { code: rawCode };
      if (typeof err["constraint"] === "string") {
        pgErr.constraint = err["constraint"];
      }
      if (typeof err["detail"] === "string") pgErr.detail = err["detail"];
      if (typeof err["message"] === "string") pgErr.message = err["message"];
      return pgErr;
    }
    current = err["cause"];
  }
  return null;
}

/**
 * Format any error into a concise, single-line, actionable string:
 * - Unwraps PostgreSQL/Drizzle `cause` instead of dumping huge raw SQL
 * - Unwraps Node `fetch` / network `cause` codes
 * - Formats Axios timeouts/HTTP statuses cleanly
 */
export function formatError(error: unknown): string {
  if (error === null || error === undefined) return "Unknown error";
  if (typeof error === "string") return error;
  if (typeof error !== "object") return String(error);

  const pgCause = extractPgCause(error);
  if (pgCause) {
    const constraint = pgCause.constraint ? ` (${pgCause.constraint})` : "";
    const reason = pgCause.detail || pgCause.message || "query failed";
    return `PG ${pgCause.code}${constraint}: ${reason}`;
  }

  const err = error as Record<string, unknown>;

  // Axios error formatting
  if (err["isAxiosError"] === true || err["name"] === "CanceledError") {
    const code = typeof err["code"] === "string" ? err["code"] : undefined;
    const response = err["response"] as Record<string, unknown> | undefined;
    const status =
      typeof response?.["status"] === "number" ? response["status"] : undefined;
    if (status) {
      const statusText =
        typeof response?.["statusText"] === "string" && response["statusText"]
          ? ` ${response["statusText"]}`
          : "";
      return `HTTP ${status}${statusText}`;
    }
    if (code === "ERR_CANCELED") {
      return `timeout (${ENV.RETRY_TIMEOUT_MS}ms)`;
    }
    if (code === "ECONNABORTED") {
      return typeof err["message"] === "string"
        ? err["message"]
        : "request timeout";
    }
    const msg =
      typeof err["message"] === "string" ? err["message"] : "network error";
    return code ? `${code}: ${msg}` : msg;
  }

  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    // DrizzleQueryError without PG code (e.g. connection timeout / pool error)
    if (error.message.startsWith("Failed query:") && cause instanceof Error) {
      const causeCode = (cause as Error & { code?: string }).code;
      return causeCode
        ? `DB ${causeCode}: ${cause.message}`
        : `DB error: ${cause.message}`;
    }
    const base =
      error.name && error.name !== "Error"
        ? `${error.name}: ${error.message}`
        : error.message;
    if (cause instanceof Error) {
      const causeCode = (cause as Error & { code?: string }).code;
      const causeDetail = causeCode
        ? `${causeCode} ${cause.message}`
        : cause.message;
      return `${base} (cause: ${causeDetail})`;
    }
    return base;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export class Logger {
  private name: string;
  private envLevel = ENV.LOG_LEVEL as LogLevel;
  private currentPriority: number = LOG_LEVEL_PRIORITY[this.envLevel] ?? 2;

  constructor(name: string) {
    const upper = name.toUpperCase();
    this.name = upper.length <= 10 ? upper.padEnd(10, " ") : upper.slice(0, 10);
  }

  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVEL_PRIORITY[level] >= this.currentPriority;
  }

  isTraceEnabled(): boolean {
    return this.shouldLog("TRACE");
  }

  isDebugEnabled(): boolean {
    return this.shouldLog("DEBUG");
  }

  trace(message: string) {
    if (this.shouldLog("TRACE")) console.debug(`[${this.name}][T] ${message}`);
  }

  debug(message: string) {
    if (this.shouldLog("DEBUG")) console.debug(`[${this.name}][D] ${message}`);
  }

  log(message: string) {
    if (this.shouldLog("INFO")) console.log(`[${this.name}][I] ${message}`);
  }

  warn(message: string) {
    if (this.shouldLog("WARN")) console.warn(`[${this.name}][W] ${message}`);
  }

  error(message: string) {
    if (this.shouldLog("ERROR")) console.error(`[${this.name}][E] ${message}`);
  }
}
