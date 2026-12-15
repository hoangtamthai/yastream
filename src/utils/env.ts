import { z } from "zod";

const booleanEnv = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (typeof val === "boolean") return val;
    if (typeof val === "string") {
      const normalized = val.trim().toLowerCase();
      if (normalized === "" || normalized === "false" || normalized === "0" || normalized === "no") {
        return false;
      }
      if (normalized === "true" || normalized === "1" || normalized === "yes") {
        return true;
      }
    }
    return val;
  }, z.boolean().default(defaultValue));

const jsonArrayEnv = <T extends z.ZodTypeAny>(
  itemSchema: T,
  defaultValue: z.infer<T>[],
) =>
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
    .default(defaultValue);

const optionalUrlEnv = z.url().or(z.literal("")).default("");

const envSchema = z.object({
  // REQUIRED
  TMDB_API_KEY: z.string().min(1, "TMDB_API_KEY is required"),

  // OPTIONAL with Defaults
  DISPLAY_NAME: z.string().default("yastream"),
  // Min title matching score (higher mean only very similar title matches)
  MIN_MATCHING_SCORE: z.coerce.number().min(0).max(100).default(75),
  MATCH_IGNORES: jsonArrayEnv(z.string(), [
    "uncut",
    "uncut version",
    "uncut ver.",
  ]),

  // Optional key
  TVDB_API_KEY: z.string().default(""),
  TMDB_KEY: z.string().default(""),
  RPDB_API_KEY: z.string().default("t0-free-rpdb-rounded-blocks"),
  DEBUG_KEY: z.string().default("debug-key"),

  // Server configuration
  DOMAIN: z.string().default("localhost"),
  PORT: z.coerce.number().default(55913),
  USER_AGENT: z.coerce
    .string()
    .default(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
    ),
  CACHE_SIZE_MB: z.coerce.number().default(100),
  // Retry configuration
  RETRY_TIMEOUT_MS: z.coerce.number().default(8000),
  RETRY_DELAY_MS: z.coerce.number().default(5000),
  RETRY_JITTER_MS: z.coerce.number().default(500),
  LOG_LEVEL: z
    .enum(["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "NONE"])
    .default("INFO"),
  // Cache warming
  WARM_CACHE: booleanEnv(true),
  // Rate limit
  CATALOG_WINDOW_MINUTES: z.coerce.number().default(10),
  CATALOG_REQUEST_LIMIT: z.coerce.number().default(20),
  META_WINDOW_MINUTES: z.coerce.number().default(10),
  META_REQUEST_LIMIT: z.coerce.number().default(20),
  STREAM_WINDOW_MINUTES: z.coerce.number().default(10),
  STREAM_REQUEST_LIMIT: z.coerce.number().default(10),
  SUBTITLES_WINDOW_MINUTES: z.coerce.number().default(10),
  SUBTITLES_REQUEST_LIMIT: z.coerce.number().default(10),
  REDIRECT_WINDOW_MINUTES: z.coerce.number().default(180),
  REDIRECT_REQUEST_LIMIT: z.coerce.number().default(200),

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
  // Postgres connection string, e.g. postgresql://user:pass@host/db?sslmode=require (Neon/Supabase/self-hosted)
  DATABASE_URL: z.string().default(""),
  DATABASE_REPLICA_URL: z.string().default(""),
  DATABASE_SUPPORTER_URL: z.string().default(""),

  // FlareSolverr
  FLARESOLVERR_URL: z.string().default(""),
  FLARESOLVERR_AUTH_HEADER: z.string().default(""),
  FLARESOLVERR_MAX_TIMEOUT: z.coerce.number().default(60000),
  FLARESOLVERR_WAIT_IN_SECONDS: z.coerce.number().default(4),

  // Puppeteer
  PUPPETEER_WS_ENDPOINT: z.string().default(""),
  PUPPETEER_AUTH_HEADER: z.string().default(""),
  PUPPETEER_TIMEOUT_MS: z.coerce.number().default(20000),

  // Proxy
  PROXY_URL: z.string().default(""),
  PROXY_PORT: z.coerce.number().default(443),
  PROXY_TMDB: booleanEnv(false),
  PROXY_KISSKH_SUBTITLE: booleanEnv(false),
  PROXY_WEBSHARE_FFPROBE_ENABLED: booleanEnv(false),
  PROXY_WEBSHARE_URL: z.string().default(""),
  PROXY_WEBSHARE_PORT: z.coerce.number().default(80),
  PROXY_WEBSHARE_USERNAME: z.string().default(""),
  PROXY_WEBSHARE_PASSWORD: z.string().default(""),

  // Job
  JOB_ENABLED: booleanEnv(false),
  JOB_CRON: z.string().default(`*/30 * * * * *`),
  // Debrid service
  TORBOX_TIMEOUT_MS: z.coerce.number().default(10000),
  // Hoster
  GOFILE_TOKEN: z.string().default(""),
  // Kisskh domains
  KISSKH_URLS: jsonArrayEnv(z.url(), [
    "https://kisskh.co",
    "https://kisskh.do",
  ]),
  KISSKH_USE_FLARESOLVERR: booleanEnv(false),
  // Mkvdrama
  MKVDRAMA_URL: z.string().default("https://mkvdrama.net"),
});

// Validate process.env
const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error(`Invalid .env`, z.treeifyError(parsed.error).properties);
  process.exit(1);
}

export const ENV = parsed.data;
