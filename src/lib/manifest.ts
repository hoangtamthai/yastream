// Docs: https://github.com/Stremio/@stremio-addon/sdk/blob/master/docs/api/responses/manifest.md
import {
  ContentType,
  FullManifestResource,
  Manifest,
  ManifestCatalog,
  ManifestExtra,
} from "@stremio-addon/sdk";
import pkg from "../../package.json" with { type: "json" };
import { Provider } from "../source/provider.js";
import { getOrigin } from "../utils/domain.js";
import { formatError, Logger } from "../utils/logger.js";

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

export function encodeConfig(config: UserConfig): string {
  return Buffer.from(JSON.stringify(config), "utf-8").toString("base64url");
}

export function decodeConfig(configBase64: string): UserConfig {
  try {
    const normalized = configBase64.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64").toString("utf-8");
    logger.debug(`Config | ${decoded}`);
    const parsed = JSON.parse(decoded) as Partial<UserConfig>;
    const base = cloneDefaultConfig();
    const config: UserConfig = {
      ...base,
      ...parsed,
      catalog: Array.isArray(parsed.catalog)
        ? parsed.catalog.map((id) => id.toLowerCase() as Provider)
        : base.catalog,
      stream: Array.isArray(parsed.stream)
        ? parsed.stream.map((id) => id.toLowerCase() as Provider)
        : base.stream,
      catalogs: Array.isArray(parsed.catalogs) ? parsed.catalogs : base.catalogs,
      meta: parsed.meta ?? base.meta,
      poster:
        parsed.poster && VALID_POSTER_PROVIDERS.has(parsed.poster)
          ? parsed.poster
          : base.poster,
      posterUrl:
        typeof parsed.posterUrl === "string"
          ? parsed.posterUrl.trim()
          : base.posterUrl,
    };
    return config;
  } catch (error) {
    logger.warn(`Invalid config base64 | ${formatError(error)}`);
    return cloneDefaultConfig();
  }
}

export function getMetaId(
  config: UserConfig,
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
