// Docs: https://github.com/Stremio/@stremio-addon/sdk/blob/master/docs/api/responses/manifest.md
import {
  ContentType,
  FullManifestResource,
  Manifest,
  ManifestCatalog,
  ManifestExtra,
} from "@stremio-addon/sdk";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { Provider } from "../source/provider.js";
import { getOrigin } from "../utils/domain.js";
import { formatError, Logger } from "../utils/logger.js";
import { isSafePublicUrl } from "../utils/url-validation.js";

const logger = new Logger("CONFIG");

export type PosterProvider = "rpdb" | "erdb" | "xrdb" | "custom";

const VALID_POSTER_PROVIDERS = new Set<PosterProvider>([
  "rpdb",
  "erdb",
  "xrdb",
  "custom",
]);

export interface UserConfig {
  catalogs: string[];
  catalog: Provider[];
  stream: Provider[];
  nsfw: boolean;
  info: boolean;
  meta: boolean;
  poster: PosterProvider;
  posterUrl: string;
  // Secret
  tbKey: string;
  mfpUrl: string;
  mfpPass: string;
  email: string;
  // Other (not on configure)
  ip: string;
}

export enum Prefix {
  IMDB = "tt",
  TMDB = "tmdb",
  TVDB = "tvdb",
  IDRAMA = "idrama",
  KISSKH = "kisskh",
  ONETOUCHTV = "onetouchtv",
  ASIANTV = "asiantv",
  KISSBAE = "kissbae",
  ANIKOTO = "anikoto",
  MKVDRAMA = "mkvdrama",
}

const defaultCatalogs = [
  `${Prefix.IDRAMA}.series.iDrama`,
  `${Prefix.IDRAMA}.series.Search`,

  `${Prefix.KISSKH}.series.Korean`,
  `${Prefix.KISSKH}.series.Search`,
  `${Prefix.KISSKH}.movie.Search`,

  `${Prefix.ONETOUCHTV}.series.Korean`,
  `${Prefix.ONETOUCHTV}.series.Search`,

  `${Prefix.ASIANTV}.series.Korean`,
  `${Prefix.ASIANTV}.series.Search`,
  `${Prefix.ASIANTV}.movie.Search`,

  `${Prefix.KISSBAE}.series.Korean`,
  `${Prefix.KISSBAE}.series.Search`,
  `${Prefix.KISSBAE}.movie.Search`,

  `${Prefix.ANIKOTO}.series.Latest`,
  `${Prefix.ANIKOTO}.series.Search`,
  `${Prefix.ANIKOTO}.movie.Search`,
];

export const defaultConfig: UserConfig = {
  catalog: [Provider.KISSKH, Provider.ONETOUCHTV],
  stream: [
    Provider.KISSKH,
    Provider.ONETOUCHTV,
    Provider.ASIANTV,
    Provider.KISSBAE,
  ],
  catalogs: defaultCatalogs,
  nsfw: false,
  info: false,
  meta: true,
  poster: "rpdb",
  posterUrl: "",
  tbKey: "",
  mfpUrl: "",
  mfpPass: "",
  email: "",
  ip: "",
};

export function cloneDefaultConfig(): UserConfig {
  return {
    ...defaultConfig,
    catalog: [...defaultConfig.catalog],
    stream: [...defaultConfig.stream],
    catalogs: [...defaultConfig.catalogs],
  };
}

const MAX_CONFIG_BASE64_LENGTH = 8192;
const VALID_PROVIDERS = new Set<string>(Object.values(Provider));

const rawConfigSchema = z.object({
  catalog: z.unknown().optional(),
  stream: z.unknown().optional(),
  catalogs: z.array(z.string().max(128)).max(100).optional().catch(undefined),
  nsfw: z.boolean().optional().catch(undefined),
  info: z.boolean().optional().catch(undefined),
  meta: z.boolean().optional().catch(undefined),
  poster: z
    .enum(["rpdb", "erdb", "xrdb", "custom"])
    .optional()
    .catch(undefined),
  posterUrl: z.string().max(2048).optional().catch(undefined),
  tbKey: z.string().max(512).optional().catch(undefined),
  mfpUrl: z.string().max(2048).optional().catch(undefined),
  mfpPass: z.string().max(512).optional().catch(undefined),
  email: z.string().max(512).optional().catch(undefined),
});

function parseProviderList(input: unknown, fallback: Provider[]): Provider[] {
  if (!Array.isArray(input)) return [...fallback];
  const result: Provider[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (
      VALID_PROVIDERS.has(normalized) &&
      !result.includes(normalized as Provider)
    ) {
      result.push(normalized as Provider);
    }
  }
  return result;
}

export function encodeConfig(config: UserConfig): string {
  return Buffer.from(JSON.stringify(config), "utf-8").toString("base64url");
}

export function decodeConfig(configBase64: string): UserConfig {
  try {
    if (!configBase64 || configBase64.length > MAX_CONFIG_BASE64_LENGTH) {
      logger.warn("Config base64 missing or exceeds max length");
      return cloneDefaultConfig();
    }

    const normalized = configBase64.replace(/-/g, "+").replace(/_/g, "/");
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + "=".repeat(padLength);
    const decoded = Buffer.from(padded, "base64").toString("utf-8");
    const rawParsed: unknown = JSON.parse(decoded);
    if (
      !rawParsed ||
      typeof rawParsed !== "object" ||
      Array.isArray(rawParsed)
    ) {
      return cloneDefaultConfig();
    }

    const parsed = rawConfigSchema.parse(rawParsed);
    const base = cloneDefaultConfig();

    let mfpUrl =
      typeof parsed.mfpUrl === "string" ? parsed.mfpUrl.trim() : base.mfpUrl;
    if (mfpUrl && !isSafePublicUrl(mfpUrl)) {
      logger.warn("Ignoring unsafe mfpUrl in user config");
      mfpUrl = "";
    }

    const config: UserConfig = {
      ...base,
      catalog: parseProviderList(parsed.catalog, base.catalog),
      stream: parseProviderList(parsed.stream, base.stream),
      catalogs: parsed.catalogs ?? base.catalogs,
      nsfw: parsed.nsfw ?? base.nsfw,
      info: parsed.info ?? base.info,
      meta: parsed.meta ?? base.meta,
      poster:
        parsed.poster && VALID_POSTER_PROVIDERS.has(parsed.poster)
          ? parsed.poster
          : base.poster,
      posterUrl:
        typeof parsed.posterUrl === "string"
          ? parsed.posterUrl.trim()
          : base.posterUrl,
      tbKey:
        typeof parsed.tbKey === "string" ? parsed.tbKey.trim() : base.tbKey,
      mfpUrl,
      mfpPass:
        typeof parsed.mfpPass === "string"
          ? parsed.mfpPass.trim()
          : base.mfpPass,
      email:
        typeof parsed.email === "string" ? parsed.email.trim() : base.email,
      ip: "",
    };

    if (logger.isDebugEnabled()) {
      logger.debug(
        `Config | catalog=${config.catalog.join(",")} stream=${config.stream.join(",")} poster=${config.poster} meta=${config.meta}`,
      );
    }
    return config;
  } catch (error) {
    logger.warn(`Invalid config base64 | ${formatError(error)}`);
    return cloneDefaultConfig();
  }
}

export function getMetaId(
  config: Pick<UserConfig, "meta">,
  providerId: string,
  imdbId?: string | null,
) {
  return config.meta || !imdbId ? providerId : imdbId;
}

function buildCatalogMap(catalogs: string[] = defaultCatalogs) {
  const manifestCatalogs = catalogs.map((catalogId) => {
    const [prefix, type, name] = catalogId.split(".");
    const extra: ManifestExtra[] =
      name === "Search"
        ? [
            { name: "skip", isRequired: false },
            { name: "search", isRequired: true },
          ]
        : [{ name: "skip", isRequired: false }];
    const manifestCatalog: ManifestCatalog = {
      id: catalogId,
      type: type as ContentType,
      name: `[${pkg.name}] ${prefix} ${name}`,
      extra,
    };
    return manifestCatalog;
  });
  return Object.groupBy(
    manifestCatalogs,
    (item) => (item.id.split(".")[0] || item.id) as Provider,
  );
}

const baseManifest: Manifest = {
  id: "community.yastream",
  contactEmail: "tamthai.de@gmail.com",
  version: pkg.version,
  catalogs: [],
  resources: [],
  logo: `${getOrigin()}/img/yas.png`,
  idPrefixes: [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.IDRAMA,
    Prefix.KISSKH,
    Prefix.ONETOUCHTV,
    Prefix.ASIANTV,
    Prefix.KISSBAE,
    Prefix.ANIKOTO,
    Prefix.MKVDRAMA,
  ],
  types: ["movie", "series"],
  name: pkg.name,
  description: pkg.description,
  behaviorHints: {
    adult: false,
    p2p: false,
    configurable: true,
    configurationRequired: false,
  },
};

let defaultManifest: Manifest | null = null;
export function buildManifest(config?: UserConfig) {
  if (!config && defaultManifest) return defaultManifest;
  const resolvedConfig = config || defaultConfig;
  const manifest: Manifest = {
    ...baseManifest,
    resources: [...baseManifest.resources],
    catalogs: [...baseManifest.catalogs],
  };
  const catalogMap = buildCatalogMap(resolvedConfig.catalogs);
  if (resolvedConfig.catalog && resolvedConfig.catalog.length > 0) {
    manifest.resources.push("catalog");
    if (resolvedConfig.meta) {
      const metaResource: FullManifestResource = {
        name: "meta",
        types: ["movie", "series"],
        idPrefixes: [
          Prefix.IDRAMA,
          Prefix.KISSKH,
          Prefix.ONETOUCHTV,
          Prefix.ASIANTV,
          Prefix.KISSBAE,
          Prefix.ANIKOTO,
          Prefix.MKVDRAMA,
        ],
      };
      manifest.resources.push(metaResource);
    }
    resolvedConfig.catalog.forEach((provider) => {
      const catalog = catalogMap[provider.toLowerCase() as Provider];
      if (catalog) {
        manifest.catalogs.push(...catalog);
      }
    });
  }

  if (resolvedConfig.stream && resolvedConfig.stream.length > 0) {
    manifest.resources.push("stream");
    manifest.resources.push("subtitles");
  }

  if (resolvedConfig === defaultConfig) {
    defaultManifest = structuredClone(manifest);
    return defaultManifest;
  }
  manifest.config = [
    { key: "config", type: "text", default: encodeConfig(resolvedConfig) },
  ];
  return manifest;
}
