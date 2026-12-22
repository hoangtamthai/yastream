import { z } from "zod";

const emptyToUndefined = (val: unknown) =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

const booleanEnv = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (typeof val === "boolean") return val;
    if (typeof val === "string") {
      const normalized = val.trim().toLowerCase();
      if (
        normalized === "" ||
        normalized === "false" ||
        normalized === "0" ||
        normalized === "no"
      ) {
        return false;
      }
      if (normalized === "true" || normalized === "1" || normalized === "yes") {
        return true;
      }
    }
    return val;
  }, z.boolean().default(defaultValue));

const numberEnv = (defaultValue: number, min = 1, max?: number) => {
  let schema = z.coerce.number().min(min);
  if (max !== undefined) {
    schema = schema.max(max);
  }
  return z.preprocess(emptyToUndefined, schema.default(defaultValue));
};

const nonEmptyStringEnv = (defaultValue: string) =>
  z.preprocess(emptyToUndefined, z.string().default(defaultValue));

const jsonArrayEnv = <T extends z.ZodTypeAny>(
  itemSchema: T,
  defaultValue: z.infer<T>[],
) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .transform((str, ctx) => {
        try {
          return JSON.parse(str);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Invalid JSON array",
          });
          return z.NEVER;
        }
      })
      .pipe(z.array(itemSchema))
      .default(defaultValue),
  );

const optionalUrlEnv = z
  .preprocess(emptyToUndefined, z.url().optional())
  .transform((val) => val ?? "");

const optionalHttpUrlEnv = z
  .preprocess(
    emptyToUndefined,
    z
      .url()
      .refine((u) => u.startsWith("http://") || u.startsWith("https://"), {
        message: "Must be an http:// or https:// URL",
      })
      .optional(),
  )
  .transform((val) => val ?? "");

const optionalWsUrlEnv = z
  .preprocess(
    emptyToUndefined,
    z
      .url()
      .refine((u) => u.startsWith("ws://") || u.startsWith("wss://"), {
        message: "Must be a ws:// or wss:// URL",
      })
      .optional(),
  )
  .transform((val) => val ?? "");

const envSchema = z.object({
  // REQUIRED
  TMDB_API_KEY: z.string().min(1, "TMDB_API_KEY is required"),

  // OPTIONAL with Defaults
  DISPLAY_NAME: nonEmptyStringEnv("yastream"),
  // Min title matching score (higher mean only very similar title matches)
  MIN_MATCHING_SCORE: numberEnv(75, 0, 100),
  MATCH_IGNORES: jsonArrayEnv(z.string(), [
    "uncut",
    "uncut version",
    "uncut ver.",
  ]),

  // Optional key
  TVDB_API_KEY: z.string().default(""),
  TMDB_KEY: z.string().default(""),
  RPDB_API_KEY: z.string().default("t0-free-rpdb-rounded-blocks"),
  DEBUG_KEY: z.string().default(""),
  METRICS_TOKEN: z.string().default(""),

  // Server configuration
  DOMAIN: nonEmptyStringEnv("localhost"),
  PORT: numberEnv(55913, 1, 65535),
  USER_AGENT: nonEmptyStringEnv(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
  ),
  CACHE_SIZE_MB: numberEnv(100, 1),
  TRUST_PROXY: z.preprocess(
    emptyToUndefined,
    z.enum(["none", "cloudflare", "xff"]).default("none"),
  ),
  FFPROBE_CONCURRENCY: numberEnv(4, 1),
  // Retry configuration
  RETRY_TIMEOUT_MS: numberEnv(15000, 1),
  RETRY_DELAY_MS: numberEnv(5000, 0),
  RETRY_JITTER_MS: numberEnv(500, 0),
  LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z.enum(["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "NONE"]).default("INFO"),
  ),
  // Cache warming
  WARM_CACHE: booleanEnv(true),
  PREFETCH_NEXT_EPISODE: booleanEnv(false),
  TMDB_CONCURRENCY: numberEnv(5, 1, 32),
  TMDB_SYNC_CHANGES: booleanEnv(false),
  // Zero preserves the existing per-request timeouts on every selected source.
  PROVIDER_TIMEOUT_MS: numberEnv(0, 0, 300_000),
  PROVIDER_CIRCUIT_BREAKER: booleanEnv(false),
  CATALOG_LAZY_ENRICHMENT: booleanEnv(true),
  // Rate limit
  CATALOG_WINDOW_MINUTES: numberEnv(10, 1),
  CATALOG_REQUEST_LIMIT: numberEnv(20, 1),
  META_WINDOW_MINUTES: numberEnv(10, 1),
  META_REQUEST_LIMIT: numberEnv(20, 1),
  STREAM_WINDOW_MINUTES: numberEnv(10, 1),
  STREAM_REQUEST_LIMIT: numberEnv(10, 1),
  SUBTITLES_WINDOW_MINUTES: numberEnv(10, 1),
  SUBTITLES_REQUEST_LIMIT: numberEnv(10, 1),
  REDIRECT_WINDOW_MINUTES: numberEnv(180, 1),
  REDIRECT_REQUEST_LIMIT: numberEnv(200, 1),

  // Analytics
  UMAMI_ENABLED: booleanEnv(false),
  UMAMI_WEBSITE_ID: z.string().default(""),
  UMAMI_SHARE_ID: z.string().default(""),
  UMAMI_URL: optionalUrlEnv,
  PROMETHEUS_ENABLED: booleanEnv(false),

  // Notification
  NTFY_URL: optionalUrlEnv,

  // Database (optional - only used when DATABASE_ENABLED is true)
  DATABASE_ENABLED: booleanEnv(false),
  // Postgres connection string, e.g. postgresql://user:pass@host/db?sslmode=verify-full
  DATABASE_URL: z.string().default(""),
  DATABASE_REPLICA_URL: z.string().default(""),
  DATABASE_SUPPORTER_URL: z.string().default(""),
  DB_POOL_MAX: numberEnv(10, 1),

  // FlareSolverr
  FLARESOLVERR_URL: optionalHttpUrlEnv,
  FLARESOLVERR_AUTH_HEADER: z.string().default(""),
  FLARESOLVERR_MAX_TIMEOUT: numberEnv(60000, 1),
  FLARESOLVERR_WAIT_IN_SECONDS: numberEnv(4, 0),

  // Puppeteer
  PUPPETEER_WS_ENDPOINT: optionalWsUrlEnv,
  PUPPETEER_AUTH_HEADER: z.string().default(""),
  PUPPETEER_TIMEOUT_MS: numberEnv(20000, 1),

  // Proxy
  PROXY_URL: z.string().default(""),
  PROXY_PORT: numberEnv(443, 1, 65535),
  PROXY_TMDB: booleanEnv(false),
  PROXY_KISSKH_SUBTITLE: booleanEnv(false),
  PROXY_WEBSHARE_FFPROBE_ENABLED: booleanEnv(false),
  PROXY_WEBSHARE_URL: z.string().default(""),
  PROXY_WEBSHARE_PORT: numberEnv(80, 1, 65535),
  PROXY_WEBSHARE_USERNAME: z.string().default(""),
  PROXY_WEBSHARE_PASSWORD: z.string().default(""),

  // Job
  JOB_ENABLED: booleanEnv(false),
  JOB_CRON: nonEmptyStringEnv("*/30 * * * * *"),
  // Debrid service
  TORBOX_TIMEOUT_MS: numberEnv(10000, 1),
  // Hoster
  GOFILE_TOKEN: z.string().default(""),
  // Kisskh domains
  KISSKH_URLS: jsonArrayEnv(z.url(), [
    "https://kisskh.co",
    "https://kisskh.do",
  ]),
  KISSKH_USE_FLARESOLVERR: booleanEnv(false),
  // Mkvdrama
  MKVDRAMA_URL: z.preprocess(
    emptyToUndefined,
    z.url().default("https://mkvdrama.net"),
  ),
});

// Validate process.env
const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error(`Invalid .env`, z.treeifyError(parsed.error).properties);
  process.exit(1);
}

export const ENV = parsed.data;
