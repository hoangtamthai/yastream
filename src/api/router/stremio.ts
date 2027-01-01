import {
  Cache,
  ContentType,
  MetaDetail,
  MetaPreview,
  ShortManifestResource,
  Stream,
  Subtitle,
} from "@stremio-addon/sdk";
import { Context, Hono } from "hono";
import {
  buildCatalogHandler,
  buildMetaHandler,
  buildStreamHandler,
  buildSubtitleHandler,
} from "../../lib/addon.js";
import {
  buildManifest,
  decodeConfig,
  defaultConfig,
  UserConfig,
} from "../../lib/manifest.js";
import { RequestTiming } from "../../service/resource/provider-results.js";
import {
  fetchAnikotoSubtitle,
  verifyAnikotoSubtitleToken,
} from "../../source/anikoto.js";
import { getSetDecryptedSubtitle } from "../../source/kisskh-subtitle.js";
import { TTL_SECS } from "../../utils/cache.js";
import { getOrigin } from "../../utils/domain.js";
import { ENV } from "../../utils/env.js";
import { formatError, Logger, sanitizeUrl } from "../../utils/logger.js";
import {
  createResourceLimiter,
  getDisplayRateLimitName,
  RouteLimiterConfig,
} from "../../utils/ratelimit/limiter.js";
import { isSafePublicUrl } from "../../utils/url-validation.js";

const logger = new Logger("SERVER");
const stremio = new Hono();
let cachedDefaultManifestJson: string | null = null;

function getResourceLimitResponse(
  resource: ShortManifestResource,
  description: string,
) {
  const name = getDisplayRateLimitName();
  switch (resource) {
    case "catalog":
      return {
        metas: [
          {
            id: "catalog.ratelimit",
            type: "series",
            name,
            description,
          } satisfies MetaPreview,
        ],
      };
    case "meta":
      return {
        meta: {
          id: "meta.ratelimit",
          type: "series",
          name,
          description,
        } satisfies MetaDetail,
      };
    case "stream":
      return {
        streams: [
          {
            name,
            description,
            externalUrl: getOrigin(),
          } satisfies Stream,
        ],
      };
    case "subtitles":
      return {
        subtitles: [
          {
            label: description,
            id: "subtitles.ratelimit",
            url: getOrigin(),
            lang: "eng",
          } satisfies Subtitle,
        ],
      };
    default:
      return { description };
  }
}

function createStremioLimiter(
  resource: ShortManifestResource,
  windowMinutes: number,
  limit: number,
) {
  return createResourceLimiter({
    resource,
    windowMinutes,
    limit,
    logger,
    buildResponse: (c, remainingSeconds, waitText) => {
      const description = `Too Many Request\nRetry after ${waitText}`;
      const limitResponse = getResourceLimitResponse(resource, description);
      return c.json(
        { ...limitResponse, retryAfter: remainingSeconds.toString() },
        200,
      );
    },
  });
}

const catalogLimiter = createStremioLimiter(
  "catalog",
  ENV.CATALOG_WINDOW_MINUTES,
  ENV.CATALOG_REQUEST_LIMIT,
);
const metaLimiter = createStremioLimiter(
  "meta",
  ENV.META_WINDOW_MINUTES,
  ENV.META_REQUEST_LIMIT,
);
const streamLimiter = createStremioLimiter(
  "stream",
  ENV.STREAM_WINDOW_MINUTES,
  ENV.STREAM_REQUEST_LIMIT,
);
const subtitlesLimiter = createStremioLimiter(
  "subtitles",
  ENV.SUBTITLES_WINDOW_MINUTES,
  ENV.SUBTITLES_REQUEST_LIMIT,
);

function isResourceEnabled(
  config: UserConfig,
  resource: ShortManifestResource,
): boolean {
  switch (resource) {
    case "catalog":
      return config.catalog.length > 0;
    case "meta":
      return config.catalog.length > 0 && config.meta;
    case "stream":
    case "subtitles":
      return config.stream.length > 0;
    default:
      return false;
  }
}

function parseStremioResourcePath(
  requestUrl: string,
  resource: ShortManifestResource,
  hasConfigPrefix: boolean,
): {
  type: ContentType;
  id: string;
  extra: Record<string, string>;
  config: Record<string, unknown>;
} | null {
  const pathname = new URL(requestUrl).pathname;
  const segments = pathname.split("/").filter(Boolean);
  const offset = hasConfigPrefix ? 1 : 0;
  if (segments[offset] !== resource) return null;

  const rest = segments.slice(offset + 1);
  if (rest.length < 2 || rest.length > 3) return null;

  const lastIdx = rest.length - 1;
  const lastSeg = rest[lastIdx]!;
  if (!lastSeg.endsWith(".json")) return null;
  rest[lastIdx] = lastSeg.slice(0, -5);

  let type: string;
  let id: string;
  try {
    type = decodeURIComponent(rest[0]!);
    id = decodeURIComponent(rest[1]!);
  } catch {
    return null;
  }
  if (!type || !id) return null;

  let extra: Record<string, string> = {};
  const rawExtra = rest[2];
  if (rawExtra) {
    let normalizedExtra = rawExtra;
    if (!rawExtra.includes("=") && /%3d/i.test(rawExtra)) {
      try {
        normalizedExtra = decodeURIComponent(rawExtra);
      } catch {
        return null;
      }
    }
    extra = Object.fromEntries(new URLSearchParams(normalizedExtra));
  }

  return {
    type: type as ContentType,
    id,
    extra,
    config: {},
  };
}

function buildCacheControl(result: Cache, isPrivate: boolean): string {
  if (isPrivate) {
    return "private, no-store";
  }
  const directives: string[] = [];
  if (Number.isInteger(result.cacheMaxAge)) {
    directives.push(`max-age=${result.cacheMaxAge}`);
  }
  if (Number.isInteger(result.staleRevalidate)) {
    directives.push(`stale-while-revalidate=${result.staleRevalidate}`);
  }
  if (Number.isInteger(result.staleError)) {
    directives.push(`stale-if-error=${result.staleError}`);
  }
  return directives.length > 0
    ? `${directives.join(", ")}, public`
    : "no-cache";
}

async function handleResourceRequest(
  c: Context,
  resource: ShortManifestResource,
  config: UserConfig,
  hasConfigPrefix: boolean,
) {
  const timing = new RequestTiming();
  if (!isResourceEnabled(config, resource)) {
    return c.json({ err: "resource not found" }, 404, {
      "Access-Control-Allow-Origin": "*",
    });
  }

  const parsed = parseStremioResourcePath(c.req.url, resource, hasConfigPrefix);
  if (!parsed) {
    return c.notFound();
  }

  let result: Cache;
  switch (resource) {
    case "catalog":
      result = await buildCatalogHandler(parsed, config, timing);
      break;
    case "meta":
      result = await buildMetaHandler(parsed, config, timing);
      break;
    case "stream":
      result = await buildStreamHandler(parsed, config, timing);
      break;
    case "subtitles":
      result = await buildSubtitleHandler(parsed, config, timing);
      break;
    default:
      return c.json({ err: "resource not found" }, 404);
  }

  const isPrivate =
    (resource === "stream" &&
      Boolean(config.tbKey || config.mfpUrl || config.mfpPass || config.ip)) ||
    (resource === "catalog" && config.poster === "custom");
  const response = c.json(result, 200, {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control":
      !isPrivate &&
      (resource === "stream" || resource === "subtitles") &&
      !result.cacheMaxAge
        ? "no-store"
        : buildCacheControl(result, isPrivate),
  });
  timing.observe(resource);
  return response;
}

// Handle manifest routes
stremio.get("/manifest.json", (c) => {
  if (!cachedDefaultManifestJson) {
    cachedDefaultManifestJson = JSON.stringify(buildManifest());
  }
  c.header("Content-Type", "application/json; charset=utf-8");
  c.header("Access-Control-Allow-Origin", "*");
  return c.body(cachedDefaultManifestJson, 200);
});

stremio.get("/:configBase64/manifest.json", (c) => {
  const config = decodeConfig(c.req.param("configBase64"));
  return c.json(buildManifest(config));
});

const resourceRoutes: Array<{
  resource: ShortManifestResource;
  limiter: RouteLimiterConfig["limiter"];
}> = [
  { resource: "catalog", limiter: catalogLimiter },
  { resource: "meta", limiter: metaLimiter },
  { resource: "stream", limiter: streamLimiter },
  { resource: "subtitles", limiter: subtitlesLimiter },
];

for (const { resource, limiter } of resourceRoutes) {
  stremio.use(`/${resource}/*`, limiter);
  stremio.get(`/${resource}/*`, (c) =>
    handleResourceRequest(c, resource, defaultConfig, false),
  );

  stremio.use(`/:configBase64/${resource}/*`, limiter);
  stremio.get(`/:configBase64/${resource}/*`, (c) => {
    const config = decodeConfig(c.req.param("configBase64"));
    return handleResourceRequest(c, resource, config, true);
  });
}

// Serve decrypted subtitles
stremio.use("/subtitle/*", subtitlesLimiter);
stremio.get("/subtitle/:url{.*}", async (c) => {
  let targetUrl: string;
  try {
    const parsedReq = new URL(c.req.url);
    const rawSuffix =
      parsedReq.pathname.slice("/subtitle/".length) + parsedReq.search;
    targetUrl = /^https?%3a/i.test(rawSuffix)
      ? decodeURIComponent(rawSuffix)
      : rawSuffix;
  } catch {
    return c.text("Invalid subtitle URL", 400);
  }

  if (!isSafePublicUrl(targetUrl)) {
    return c.text("Invalid subtitle URL", 400);
  }

  try {
    const decryptedSubtitle = await getSetDecryptedSubtitle(targetUrl);
    if (decryptedSubtitle) {
      return c.text(decryptedSubtitle, 200, {
        "Content-Type": "text/vtt; charset=utf-8;",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": `max-age=${TTL_SECS.stream}, public`,
      });
    }
    logger.warn(`Missing decrypted subtitle | ${sanitizeUrl(targetUrl)}`);
    return c.text("Subtitle not found or decryption failed", 404);
  } catch (error) {
    logger.warn(
      `Fail decrypted subtitle | ${sanitizeUrl(targetUrl)} | ${formatError(error)}`,
    );
    return c.text("Invalid subtitle URL", 400);
  }
});

// Serve Referer-protected Anikoto subtitles
stremio.use("/anikoto/subtitle", subtitlesLimiter);
stremio.get("/anikoto/subtitle", async (c) => {
  const token = c.req.query("token");
  if (!token) {
    return c.text("Missing subtitle token", 400);
  }
  const targetUrl = verifyAnikotoSubtitleToken(token);
  if (!targetUrl || !isSafePublicUrl(targetUrl)) {
    return c.text("Invalid subtitle token", 400);
  }
  const subtitle = await fetchAnikotoSubtitle(targetUrl);
  if (!subtitle) {
    return c.text("Subtitle not found", 404);
  }
  return c.text(subtitle.body, 200, {
    "Content-Type": subtitle.contentType,
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": `max-age=${TTL_SECS.stream}, public`,
  });
});

export default stremio;
