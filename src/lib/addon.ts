import {
  AddonCatalogHandlerArgs,
  Cache,
  ContentType,
  MetaDetail,
  MetaHandlerArgs,
  MetaPreview,
  ShortManifestResource,
  Stream,
  StreamHandlerArgs,
  Subtitle,
  SubtitlesHandlerArgs,
} from "@stremio-addon/sdk";
import {
  getProviderContentById,
  upsertProviderContent,
} from "../db/queries.js";
import { ProviderContentInsert } from "../db/schema/provider_content.js";
import { registerMkvdramaJobRunner, startCronJob } from "../service/job/job.js";
import ProviderService from "../service/provider/provider-service.js";
import { AsiantvScraper } from "../source/asiantv.js";
import { IDramaScraper } from "../source/idrama.js";
import { KissbaeScraper } from "../source/kissbae.js";
import { KissKHScraperr } from "../source/kisskh.js";
import { KkphimScraper } from "../source/kkphim.js";
import { ContentDetail, ContentId } from "../source/meta.js";
import { MkvdramaScraper } from "../source/mkvdrama.js";
import { OnetouchtvScrapper } from "../source/onetouchtv.js";
import { BaseProvider, Provider } from "../source/provider.js";
import { tmdb } from "../source/tmdb.js";
import { tvdb } from "../source/tvdb.js";
import { cache, TTL_MS, TTL_SECS } from "../utils/cache.js";
import { hashMD5 } from "../utils/crypto.js";
import { handleError } from "../utils/error.js";
import { extractTitle } from "../utils/format.js";
import { Logger } from "../utils/logger.js";
import { defaultConfig, Prefix, UserConfig } from "./manifest.js";

const kisskh = new KissKHScraperr(Provider.KISSKH);
const idrama = new IDramaScraper(Provider.IDRAMA);
const kkphim = new KkphimScraper(Provider.KKPHIM);
const onetouchtv = new OnetouchtvScrapper(Provider.ONETOUCHTV);
const asiantv = new AsiantvScraper(Provider.ASIANTV);
const kissbae = new KissbaeScraper(Provider.KISSBAE);
const mkvdrama = new MkvdramaScraper(Provider.MKVDRAMA);
registerMkvdramaJobRunner(mkvdrama);
startCronJob();

const providers: BaseProvider[] = [
  kisskh,
  onetouchtv,
  asiantv,
  kissbae,
  idrama,
  kkphim,
  mkvdrama,
];
const providersMap = new Map<Provider, BaseProvider>(
  providers.map((provider) => [provider.name, provider]),
);
const logger = new Logger("ADDON");

function parseSafeYear(value: number | string | undefined | null): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const asInt = parseInt(value, 10);
    if (Number.isFinite(asInt) && asInt > 1800 && asInt < 2200) return asInt;
    const parsedDate = new Date(value).getFullYear();
    if (Number.isFinite(parsedDate)) return parsedDate;
  }
  return new Date().getFullYear();
}

function parsePositiveInt(val?: string): number | undefined {
  if (!val) return undefined;
  const n = parseInt(val, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function withEpisodeInfo(
  content: ContentDetail,
  season?: number,
  episode?: number,
  defaultToOne = false,
): ContentDetail {
  // Always return a fresh copy so concurrent requests never mutate cached ContentDetail
  const copy: ContentDetail = { ...content };
  if (season !== undefined) {
    copy.season = season;
  } else if (defaultToOne) {
    copy.season = 1;
  }
  if (episode !== undefined) {
    copy.episode = episode;
  } else if (defaultToOne) {
    copy.episode = 1;
  }
  return copy;
}

type ProviderKey =
  | "kisskhId"
  | "onetouchtvId"
  | "asiantvId"
  | "kissbaeId"
  | "mkvdramaId";

interface ProviderResolverSpec {
  prefix: Prefix;
  provider: Provider;
  idField: ProviderKey;
  fetchDetail: (
    externalId: string,
  ) => Promise<{ title: string; year: number; image: string | null } | null>;
}

const PROVIDER_RESOLVERS: ProviderResolverSpec[] = [
  {
    prefix: Prefix.KISSKH,
    provider: Provider.KISSKH,
    idField: "kisskhId",
    fetchDetail: async (id) => {
      const detail = await kisskh.getDetail(id);
      if (!detail) return null;
      const extracted = extractTitle(detail.title);
      return {
        title: extracted.title,
        year: extracted.year || parseSafeYear(detail.releaseDate),
        image: detail.thumbnail || null,
      };
    },
  },
  {
    prefix: Prefix.ONETOUCHTV,
    provider: Provider.ONETOUCHTV,
    idField: "onetouchtvId",
    fetchDetail: async (id) => {
      const res = await onetouchtv.getDetail(id);
      const detail = res?.result;
      if (!detail) return null;
      const extracted = extractTitle(detail.title);
      return {
        title: extracted.title,
        year: extracted.year || parseSafeYear(detail.year),
        image: detail.image || null,
      };
    },
  },
  {
    prefix: Prefix.ASIANTV,
    provider: Provider.ASIANTV,
    idField: "asiantvId",
    fetchDetail: async (id) => {
      const detail = await asiantv.getDetail(id);
      if (!detail) return null;
      const extracted = extractTitle(detail.title);
      return {
        title: extracted.title,
        year: extracted.year || parseSafeYear(detail.year),
        image: detail.poster ? asiantv.imageUrl(detail.poster) : null,
      };
    },
  },
  {
    prefix: Prefix.KISSBAE,
    provider: Provider.KISSBAE,
    idField: "kissbaeId",
    fetchDetail: async (id) => {
      const detail = await kissbae.getDetail(id);
      if (!detail) return null;
      return {
        title: detail.title,
        year: parseSafeYear(detail.year),
        image: detail.poster || null,
      };
    },
  },
  {
    prefix: Prefix.MKVDRAMA,
    provider: Provider.MKVDRAMA,
    idField: "mkvdramaId",
    fetchDetail: async (id) => {
      const data = await mkvdrama.getDetailAndEpisodes(id);
      if (!data?.detail) return null;
      const extracted = extractTitle(data.detail.name);
      return {
        title: extracted.title,
        year: extracted.year || parseSafeYear(data.detail.released),
        image: data.detail.poster || null,
      };
    },
  },
];

async function resolveMetaContent(
  prefix: "imdb" | "tmdb" | "tvdb",
  externalId: string,
  contentType: ContentType,
  season?: number,
  episode?: number,
): Promise<ContentDetail | null> {
  const seasonNum = season ?? 1;
  const contentKey = `content:${prefix}:${contentType}:${externalId}:${seasonNum}`;
  let content: ContentDetail | null = cache.get(contentKey);

  if (!content) {
    const lookup: ContentId =
      prefix === "imdb"
        ? { imdbId: externalId }
        : prefix === "tmdb"
          ? { tmdbId: parseInt(externalId, 10) }
          : { tvdbId: parseInt(externalId, 10) };

    const dbContent = await ProviderService.getDbContent(
      contentType,
      lookup,
      seasonNum,
    );
    if (dbContent) {
      content = dbContent;
      if (prefix === "imdb") content.imdbId = externalId;
    } else if (prefix === "imdb") {
      content = await tmdb.findDetailImdb(externalId, contentType);
    } else if (prefix === "tmdb") {
      content = await tmdb.getDetailTmdb(externalId, contentType);
    } else {
      content = await tvdb.getDetailTvdb(externalId, contentType);
    }

    if (content) {
      cache.set(contentKey, content, TTL_MS.content);
    }
  }

  if (!content) {
    logger.warn(`Not found ${prefix.toUpperCase()} ${externalId}`);
    return null;
  }
  return withEpisodeInfo(content, season, episode, false);
}

async function resolveProviderContent(
  spec: ProviderResolverSpec,
  externalId: string,
  argsType: ContentType,
  season?: number,
  episode?: number,
): Promise<ContentDetail | null> {
  const contentType: ContentType = argsType === "series" ? "series" : "movie";
  const seasonNum = season ?? 1;
  const contentKey = `content:${spec.provider}:${contentType}:${externalId}:${seasonNum}`;
  let content: ContentDetail | null = cache.get(contentKey);

  if (!content) {
    const dbContent = await ProviderService.getDbContent(
      contentType,
      { [spec.idField]: externalId },
      seasonNum,
    );
    if (dbContent) {
      logger.log(`Found DB content ${contentKey}`);
      content = dbContent;
    } else {
      const providerContentId = `${spec.prefix}:${externalId}`;
      const existing = await getProviderContentById(providerContentId);
      if (existing) {
        content = {
          id: externalId,
          [spec.idField]: externalId,
          type: argsType,
          title: existing.title,
          year: existing.year,
        };
      } else {
        const fetched = await spec.fetchDetail(externalId);
        if (!fetched) return null;
        content = {
          id: externalId,
          [spec.idField]: externalId,
          type: argsType,
          title: fetched.title,
          year: fetched.year,
        };
        const providerContentRow: ProviderContentInsert = {
          id: `${spec.provider}:${externalId}`,
          contentId: null,
          provider: spec.provider,
          externalId,
          title: fetched.title,
          year: fetched.year,
          type: argsType,
          image: fetched.image,
          ttl: TTL_MS.content,
        };
        await upsertProviderContent(providerContentRow);
      }
    }
    cache.set(contentKey, content, TTL_MS.content);
  }

  return withEpisodeInfo(content, season, episode, true);
}

async function getContent(
  args: MetaHandlerArgs | StreamHandlerArgs | SubtitlesHandlerArgs,
): Promise<ContentDetail | null> {
  const contentType: ContentType = args.type === "series" ? "series" : "movie";

  if (args.id.startsWith(Prefix.IMDB)) {
    const [imdbId, seasonStr, episodeStr] = args.id.split(":");
    if (!imdbId) return null;
    return resolveMetaContent(
      "imdb",
      imdbId,
      contentType,
      parsePositiveInt(seasonStr),
      parsePositiveInt(episodeStr),
    );
  }

  const [prefix, externalId, seasonStr, episodeStr] = args.id.split(":");
  if (!prefix || !externalId) return null;
  const season = parsePositiveInt(seasonStr);
  const episode = parsePositiveInt(episodeStr);

  if (prefix === Prefix.TMDB) {
    return resolveMetaContent("tmdb", externalId, contentType, season, episode);
  }
  if (prefix === Prefix.TVDB) {
    return resolveMetaContent("tvdb", externalId, contentType, season, episode);
  }
  if (prefix === Prefix.IDRAMA) {
    const contentKey = `content:idrama:${externalId}`;
    let content: ContentDetail | null = cache.get(contentKey);
    if (!content) {
      const detail = await idrama.getStreamDetail(externalId);
      if (!detail) return null;
      content = {
        id: externalId,
        idramaId: externalId,
        title: detail.title,
        year: detail.year,
        type: args.type,
      };
      cache.set(contentKey, content, TTL_MS.content);
    }
    return withEpisodeInfo(content, season, episode, true);
  }

  const spec = PROVIDER_RESOLVERS.find((r) => r.prefix === prefix);
  if (!spec) return null;
  return resolveProviderContent(spec, externalId, args.type, season, episode);
}

export async function buildCatalogHandler(
  args: AddonCatalogHandlerArgs,
  config: UserConfig = defaultConfig,
): Promise<{ metas: MetaPreview[] } & Cache> {
  logger.log(`Catalog | ${args.id}`);
  try {
    const { id, type } = args;
    const { skip, search } = args.extra;
    const posterKey =
      config.poster === "custom" && config.posterUrl
        ? `custom:${hashMD5(config.posterUrl)}`
        : config.poster;
    const catalogKey = `catalog:${type}:${id}:${skip}:${search}:${config.nsfw}:${posterKey}:${config.meta}`;
    const cacheCatalog = cache.get(catalogKey);
    if (cacheCatalog) return cacheCatalog;

    const filteredProviders = filterProvider(providers, id, config, "catalog");
    const [prefix] = id.split(".");
    if (!prefix) return { metas: [] };

    const provider = providersMap.get(prefix as Provider);
    if (!provider) {
      logger.debug(`No provider found for prefix ${prefix}`);
      return { metas: [] };
    }
    if (!filteredProviders.includes(provider)) {
      logger.debug(`Provider ${prefix} is not selected`);
      return { metas: [] };
    }

    const metas = search
      ? await provider.searchCatalog(args, config)
      : await provider.getCatalog(args, config);
    const metaPreviews: { metas: MetaPreview[] } & Cache = { metas };
    if (metas.length > 0) {
      metaPreviews.cacheMaxAge = 2 * 60 * 60;
      cache.set(catalogKey, metaPreviews, 4 * 60 * 60 * 1000);
    }
    return metaPreviews;
  } catch (error) {
    handleError(error, logger, `Catalog handler failed (${args.id})`);
    return { metas: [] };
  }
}

export async function buildMetaHandler(
  args: MetaHandlerArgs,
  config: UserConfig = defaultConfig,
): Promise<{ meta: MetaDetail } & Cache> {
  logger.log(`Meta | ${args.id}`);
  const { id, type } = args;
  const metaKey = `meta:${type}:${id}`;
  const cacheMeta = cache.get(metaKey);
  if (cacheMeta) return cacheMeta;

  const defaultMeta: { meta: MetaDetail } & Cache = {
    meta: {
      id: args.id,
      type: args.type,
      name: "Error getting meta. Please try again later.",
    },
  };
  try {
    const content = await getContent(args);
    if (!content) return defaultMeta;

    const [prefix] = args.id.split(":");
    if (!prefix) return defaultMeta;

    const filteredProviders = filterProvider(
      providers,
      args.id,
      config,
      "meta",
    );
    const provider = providersMap.get(prefix as Provider);
    if (!provider) {
      logger.debug(`No meta provider found for prefix ${prefix}`);
      return defaultMeta;
    }
    if (!filteredProviders.includes(provider)) {
      logger.debug(`Meta provider ${prefix} is not selected`);
      return defaultMeta;
    }

    const detail = await provider.getMeta(content, args.type);
    if (detail) {
      const result: { meta: MetaDetail } & Cache = {
        meta: detail,
        cacheMaxAge: 1 * 60 * 60,
      };
      cache.set(metaKey, result, 4 * 60 * 60 * 1000);
      return result;
    }
    return defaultMeta;
  } catch (error) {
    handleError(error, logger, `Meta handler failed (${args.id})`);
    return defaultMeta;
  }
}

export async function buildStreamHandler(
  args: StreamHandlerArgs,
  config: UserConfig = defaultConfig,
): Promise<{ streams: Stream[] } & Cache> {
  logger.log(`Stream | ${args.id}`);
  try {
    const secretHash = hashMD5(
      `${config.tbKey}:${config.mfpUrl}:${config.mfpPass}`,
    );
    const streamKey = `streams:${args.type}:${args.id}:${JSON.stringify(config.stream)}:${config.info}:${secretHash}`;
    const cacheStreams = cache.get(streamKey);
    if (cacheStreams) return cacheStreams;

    const content = await getContent(args);
    if (!content) return { streams: [] };

    const filteredProviders = filterProvider(
      providers,
      args.id,
      config,
      "stream",
    );
    const results = await Promise.allSettled(
      filteredProviders.map((provider) => provider.getStreams(content, config)),
    );
    const streams = results
      .filter(
        (r): r is PromiseFulfilledResult<Stream[]> => r.status === "fulfilled",
      )
      .flatMap((r) => r.value);

    const notDone = streams.some((stream) => stream.url == undefined);
    const streamResults: { streams: Stream[] } & Cache = { streams };
    if (streams.length > 0 && !notDone) {
      streamResults.cacheMaxAge = 1 * 60 * 60;
      cache.set(streamKey, streamResults, TTL_MS.stream);
    }
    return streamResults;
  } catch (error) {
    handleError(error, logger, `Streams handler failed (${args.id})`);
    return { streams: [] };
  }
}

export async function buildSubtitleHandler(
  args: SubtitlesHandlerArgs,
  config: UserConfig = defaultConfig,
): Promise<{ subtitles: Subtitle[] } & Cache> {
  logger.log(`Subtitles | ${args.id}`);
  try {
    const { id, type } = args;
    const subtitleKey = `subtitles:${type}:${id}:${JSON.stringify(config.stream)}`;
    const cacheAllSubtitles = cache.get(subtitleKey);
    if (cacheAllSubtitles) return cacheAllSubtitles;

    const content = await getContent(args);
    if (content == null) return { subtitles: [] };

    const { season, episode } = content;
    const filteredProviders = filterProvider(
      providers,
      id,
      config,
      "subtitles",
    );
    const results = await Promise.allSettled(
      filteredProviders.map(async (provider) => {
        const providerSubtitleKey = `subtitles:${type}:${provider.name}:${content.id}:${season}:${episode}`;
        const cacheSubtitles: Subtitle[] | null = cache.get(providerSubtitleKey);
        if (cacheSubtitles) return cacheSubtitles;
        const providerSubtitles = await provider.getSubtitles(content);
        if (providerSubtitles && providerSubtitles.length > 0) {
          cache.set(providerSubtitleKey, providerSubtitles, TTL_MS.stream);
          return providerSubtitles;
        }
        return [];
      }),
    );
    const subsResults = results
      .filter(
        (r): r is PromiseFulfilledResult<Subtitle[]> =>
          r.status === "fulfilled",
      )
      .flatMap((r) => r.value);
    const subtitleResults: { subtitles: Subtitle[] } & Cache = {
      subtitles: subsResults,
    };
    if (subsResults.length > 0) {
      subtitleResults.cacheMaxAge = TTL_SECS.stream;
      cache.set(subtitleKey, subtitleResults, TTL_MS.stream);
    }
    return subtitleResults;
  } catch (error) {
    handleError(error, logger, `Subtitles handler failed (${args.id})`);
    return { subtitles: [] };
  }
}

function filterProvider(
  allProviders: BaseProvider[],
  id: string,
  config: UserConfig,
  resource: ShortManifestResource,
) {
  let configResource: Provider[] = [];
  if (resource === "catalog" || resource === "meta") {
    configResource = config.catalog;
  } else if (resource === "stream" || resource === "subtitles") {
    configResource = config.stream;
  }
  return allProviders.filter(
    (provider) =>
      configResource.includes(provider.name) &&
      provider.supportedPrefix.some((prefix) => id.startsWith(prefix)),
  );
}
