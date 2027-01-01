import { AxiosError } from "axios";
import { currentOperation, Failure, recordFailure } from "./operation.js";
import { extractPgCause, formatError, Logger } from "./logger.js";

enum ErrorName {
  ERROR = "Error",
  RATE_LIMIT = "RATELIMIT",
  FUSE = "FUSE",
  MATCHING = "MATCHING",
  UNKNOWN = "UNKNOWN",
  // PROBE
  PROBE_INFO = "PROBE",
  // DB
  DB_LOCK = "DB_LOCK",
  DB_FOREIGN_KEY = "DB_FK",
  DB_UNIQUE = "DB_UNIQUE",
  // Meta
  TMDB = "TMDB",
  TVDB = "TVDB",
  // FlareSolverr
  FLARESOLVERR = "FLARESOLVERR",
  // TORBOX
  TORBOX = "TORBOX",
  // OUO
  OUO = "OUO",
  // VIEWCRATE
  VIEWCRATE = "VIEWCRATE",
  // FILECRYPT
  FILECRYPT = "FILECRYPT",
  // DECRYPTIT
  DECRYPTIT = "DECRYPTIT",
  // KISSKH
  KISSKH_DETAIL = "KISSKH_DETAIL",
  KISSKH_EPISODE = "KISSKH_EPISODE",
  KISSKH_TOKEN = "KISSKH_TOKEN",
  // ONETOUCHTV
  ONETOUCHTV_SEARCH = "ONETOUCHTV_SEARCH",
  ONETOUCHTV_DETAIL = "ONETOUCHTV_DETAIL",
  ONETOUCHTV_EPISODE = "ONETOUCHTV_EPISODE",
  // MKVDRAMA
  MKVDRAMA = "MKVDRAMA",
}

const defaultLogger = new Logger("ERROR");

export class AppError extends Error {
  readonly logLevel: "warn" | "error";

  constructor(
    name: ErrorName,
    message: string,
    logLevel: "warn" | "error" = "error",
  ) {
    super(message);
    this.name = name;
    this.logLevel = logLevel;
  }
}

export class RateLimitError extends AppError {
  constructor(message: string) {
    super(ErrorName.RATE_LIMIT, message, "warn");
  }
}
export class TmdbError extends AppError {
  constructor(message: string) {
    super(ErrorName.TMDB, message, "warn");
  }
}
export class TvdbError extends AppError {
  constructor(message: string) {
    super(ErrorName.TVDB, message, "warn");
  }
}
export class FuseError extends AppError {
  constructor(message: string) {
    super(ErrorName.FUSE, message, "warn");
  }
}
export class MatchingError extends AppError {
  constructor(message: string) {
    super(ErrorName.MATCHING, message, "warn");
  }
}
export class ProbeInfoError extends AppError {
  constructor(message: string) {
    super(ErrorName.PROBE_INFO, message, "warn");
  }
}
export class FlareSolverrError extends AppError {
  constructor(message: string) {
    super(ErrorName.FLARESOLVERR, message, "error");
  }
}
export class TorboxAuthError extends AppError {
  constructor(message: string) {
    super(ErrorName.TORBOX, message, "warn");
  }
}
export class OuoError extends AppError {
  constructor(message: string) {
    super(ErrorName.OUO, message, "error");
  }
}
export class ViewcrateError extends AppError {
  constructor(message: string) {
    super(ErrorName.VIEWCRATE, message, "error");
  }
}
export class FilecryptError extends AppError {
  constructor(message: string) {
    super(ErrorName.FILECRYPT, message, "error");
  }
}
export class DecryptitError extends AppError {
  constructor(message: string) {
    super(ErrorName.DECRYPTIT, message, "error");
  }
}
export class KisskhDetailError extends AppError {
  constructor(message: string) {
    super(ErrorName.KISSKH_DETAIL, message, "warn");
  }
}
export class KisskhEpisodeError extends AppError {
  constructor(message: string) {
    super(ErrorName.KISSKH_EPISODE, message, "warn");
  }
}
export class KisskhTokenError extends AppError {
  constructor(message: string) {
    super(ErrorName.KISSKH_TOKEN, message, "error");
  }
}
export class OnetouchSearchError extends AppError {
  constructor(message: string) {
    super(ErrorName.ONETOUCHTV_SEARCH, message, "warn");
  }
}
export class OnetouchDetailError extends AppError {
  constructor(message: string) {
    super(ErrorName.ONETOUCHTV_DETAIL, message, "warn");
  }
}
export class OnetouchEpisodeError extends AppError {
  constructor(message: string) {
    super(ErrorName.ONETOUCHTV_EPISODE, message, "warn");
  }
}
export class MkvdramaError extends AppError {
  constructor(message: string) {
    super(ErrorName.MKVDRAMA, message, "error");
  }
}

function joinLog(message: string, detail: string): string {
  return message ? `${message} | ${detail}` : detail;
}

export function providerFailure(error: unknown): Failure {
  if (error instanceof RateLimitError) return "limited";
  if (error instanceof TorboxAuthError) return "auth";
  if (
    error instanceof FuseError ||
    error instanceof MatchingError ||
    error instanceof KisskhEpisodeError
  )
    return "unavailable";
  if (error instanceof AxiosError) {
    if (error.code === "ERR_CANCELED") return "cancelled";
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT")
      return "timeout";
    const status = error.response?.status;
    if (status === 429) return "limited";
    if (status === 401 || status === 403) return "auth";
    if (status && status < 500) return "unavailable";
  }
  return "failed";
}

// Some provider APIs expose [] or null on error. Keep the underlying outcome
// for the collector before converting the failure to the public fallback.
export function handleProviderError(
  error: unknown,
  logger: Logger,
  message = "",
) {
  if (!currentOperation()?.failure) recordFailure(providerFailure(error));
  return handleError(error, logger, message);
}

export function handleError(
  error: unknown,
  logger: Logger = defaultLogger,
  message: string = "",
): Error {
  if (error instanceof AppError) {
    logger[error.logLevel](
      joinLog(message, `[${error.name}] ${error.message}`),
    );
    return error;
  }

  // Classify Postgres / Drizzle errors by SQLSTATE code (unwrapping error.cause)
  const pgCause = extractPgCause(error);
  if (pgCause && error instanceof Error) {
    const formatted = formatError(error);
    if (pgCause.code === "23505" || pgCause.code === "23503") {
      logger.warn(joinLog(message, formatted));
      logger.debug(error.message);
      return error;
    }
    logger.error(joinLog(message, formatted));
    if (pgCause.code !== "40P01" && pgCause.code !== "55P03") {
      logger.debug(error.message);
    }
    return error;
  }

  // Classify Axios timeouts / 4xx as warnings instead of errors
  if (error instanceof AxiosError) {
    const status = error.response?.status;
    const isTimeoutOr4xx =
      error.code === "ERR_CANCELED" ||
      error.code === "ECONNABORTED" ||
      (status !== undefined && status >= 400 && status < 500);
    const level = isTimeoutOr4xx ? "warn" : "error";
    logger[level](joinLog(message, formatError(error)));
    return error;
  }

  if (error instanceof Error) {
    const errMsg = error.message.toLowerCase();
    const formatted = formatError(error);
    if (
      errMsg.includes("database is locked") ||
      errMsg.includes("could not obtain lock") ||
      errMsg.includes("deadlock")
    ) {
      logger.error(joinLog(message, formatted));
      return error;
    }
    if (
      errMsg.includes("foreign key") ||
      errMsg.includes("unique constraint")
    ) {
      logger.warn(joinLog(message, formatted));
      return error;
    }
    logger.error(joinLog(message, formatted));
    if (error.message.startsWith("Failed query:")) {
      logger.debug(error.message);
    }
    return error;
  }

  const wrapped = new Error(formatError(error));
  wrapped.name = ErrorName.UNKNOWN;
  logger.error(joinLog(message, wrapped.message));
  return wrapped;
}
