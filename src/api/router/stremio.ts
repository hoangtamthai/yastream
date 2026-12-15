import {
  AddonBuilder,
  createRouter,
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
  UserConfig,
} from "../../lib/manifest.js";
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

const logger = new Logger("SERVER");
const stremio = new Hono();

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

function createAddonRouter(config?: UserConfig) {
  const manifest = buildManifest(config);
  const builder = new AddonBuilder(manifest);

  if (manifest.resources.includes("catalog")) {
    builder.defineCatalogHandler((args) => buildCatalogHandler(args, config));
  }
  if (
    manifest.resources.includes("meta") ||
    manifest.resources.some(
      (r) => typeof r === "object" && "name" in r && r.name === "meta",
    )
  ) {
    builder.defineMetaHandler((args) => buildMetaHandler(args, config));
  }
  if (manifest.resources.includes("stream")) {
    builder.defineStreamHandler((args) => buildStreamHandler(args, config));
  }
  if (manifest.resources.includes("subtitles")) {
    builder.defineSubtitlesHandler((args) =>
      buildSubtitleHandler(args, config),
    );
  }
  return createRouter(builder.getInterface());
}

// Build default addon router once instead of per-request
const defaultAddonRouter = createAddonRouter();

async function handleAddonRequest(
  c: Context,
  addonRouter: ReturnType<typeof createRouter>,
) {
  const response = await addonRouter(c.req.raw);
  if (response) {
    c.header(
      "Cache-Control",
      response.headers.get("Cache-Control") || "no-cache",
    );
  }
  return response || c.notFound();
}

// Handle manifest routes
stremio.get("/manifest.json", (c) => c.json(buildManifest()));
stremio.get("/:configBase64/manifest.json", (c) => {
  const config = decodeConfig(c.req.param("configBase64"));
  return c.json(buildManifest(config));
});

const resourceRoutes: Array<{
  suffix: string;
  limiter: RouteLimiterConfig["limiter"];
}> = [
  { suffix: "catalog/*", limiter: catalogLimiter },
  { suffix: "meta/*", limiter: metaLimiter },
  { suffix: "stream/*", limiter: streamLimiter },
  { suffix: "subtitles/*", limiter: subtitlesLimiter },
];

for (const { suffix, limiter } of resourceRoutes) {
  stremio.use(`/${suffix}`, limiter);
  stremio.get(`/${suffix}`, (c) => handleAddonRequest(c, defaultAddonRouter));

  stremio.use(`/:configBase64/${suffix}`, limiter);
  stremio.get(`/:configBase64/${suffix}`, (c) => {
    const config = decodeConfig(c.req.param("configBase64"));
    return handleAddonRequest(c, createAddonRouter(config));
  });
}

function isAllowedSubtitleUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    // Block loopback / link-local / private network SSRF targets
    if (
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("169.254.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Serve decrypted subtitles
stremio.use("/subtitle/*", subtitlesLimiter);
stremio.get("/subtitle/:url{.*}", async (c) => {
  const encodedUrl = c.req.param("url");
  if (!isAllowedSubtitleUrl(encodedUrl)) {
    return c.text("Invalid subtitle URL", 400);
  }

  try {
    const decryptedSubtitle = await getSetDecryptedSubtitle(encodedUrl);
    if (decryptedSubtitle) {
      return c.text(decryptedSubtitle, 200, {
        "Content-Type": "text/vtt; charset=utf-8;",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": `max-age=${TTL_SECS.stream}, public`,
      });
    }
    logger.warn(`Missing decrypted subtitle | ${sanitizeUrl(encodedUrl)}`);
    return c.text("Subtitle not found or decryption failed", 404);
  } catch (error) {
    logger.warn(
      `Fail decrypted subtitle | ${sanitizeUrl(encodedUrl)} | ${formatError(error)}`,
    );
    return c.text("Invalid subtitle URL", 400);
  }
});

export default stremio;
