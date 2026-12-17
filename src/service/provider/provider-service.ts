import { ContentType, MetaDetail } from "@stremio-addon/sdk";
import { uuidv7 } from "uuidv7";
import {
  getContentByTmdb,
  getContentJoinProviderById,
  getCountProviderContent,
  getProviderContentsById,
  upsertContent,
  upsertProviderContent,
} from "../../db/queries.js";
import { extractCount } from "../../db/query/helpers.js";
import { getMetaId, Prefix, UserConfig } from "../../lib/manifest.js";
import { ContentDetail, ContentId } from "../../source/meta.js";
import { getPosterUrl, PosterParam } from "../../source/poster/poster.js";
import { Provider } from "../../source/provider.js";
import { tmdb } from "../../source/tmdb.js";
import { TTL_MS } from "../../utils/cache.js";
import { extractTitle } from "../../utils/format.js";

export interface CatalogPreviewInput {
  provider: Provider;
  externalId: string;
  prefix: Prefix;
  title: string;
  type: ContentType;
  sitePoster: string;
  year?: number;
  tmdbDetail?: ContentDetail | null;
  tmdbIdOverride?: string;
  saveToDb?: boolean;
  isNsfw?: boolean;
  nsfwThumbnail?: string;
  includeBackground?: boolean;
}

type ProviderIdKey =
  | "kisskhId"
  | "onetouchtvId"
  | "asiantvId"
  | "kissbaeId"
  | "mkvdramaId";

const PROVIDER_ID_MAPPINGS: ReadonlyArray<{
  provider: Provider;
  prefix: Prefix;
  key: ProviderIdKey;
}> = [
  { provider: Provider.KISSKH, prefix: Prefix.KISSKH, key: "kisskhId" },
  {
    provider: Provider.ONETOUCHTV,
    prefix: Prefix.ONETOUCHTV,
    key: "onetouchtvId",
  },
  { provider: Provider.ASIANTV, prefix: Prefix.ASIANTV, key: "asiantvId" },
  { provider: Provider.KISSBAE, prefix: Prefix.KISSBAE, key: "kissbaeId" },
  { provider: Provider.MKVDRAMA, prefix: Prefix.MKVDRAMA, key: "mkvdramaId" },
];

const PROVIDER_TO_KEY = new Map<Provider, ProviderIdKey>(
  PROVIDER_ID_MAPPINGS.map(({ provider, key }) => [provider, key]),
);

function hasProviderContents<T extends { providerContent?: unknown[] }>(
  record: T | null | undefined,
): record is T & { providerContent: NonNullable<T["providerContent"]> } {
  return Boolean(record && record.providerContent && record.providerContent.length > 0);
}

class ProviderService {
  static async getTotalProviderContent() {
    return extractCount(await getCountProviderContent());
  }

  static async getSameProviderContent(id: string) {
    const record = await getProviderContentsById(id);
    return hasProviderContents(record) ? record : null;
  }

  static async getContentAndProvider(type: ContentType, contentId: ContentId) {
    const { imdbId, tmdbId, tvdbId } = contentId;
    if (imdbId || tmdbId || tvdbId) {
      const record = await getContentJoinProviderById(
        type,
        imdbId,
        tmdbId,
        tvdbId,
      );
      if (hasProviderContents(record)) return record;
    }

    for (const { prefix, key } of PROVIDER_ID_MAPPINGS) {
      const externalId = contentId[key];
      if (!externalId) continue;
      const record = await ProviderService.getSameProviderContent(
        `${prefix}:${externalId}`,
      );
      if (record) return record;
    }

    return null;
  }

  static async getDbContent(
    type: ContentType,
    contentId: ContentId,
    season: number,
  ): Promise<ContentDetail | null> {
    const { imdbId, tmdbId, tvdbId } = contentId;
    const id =
      imdbId ??
      tmdbId?.toString() ??
      tvdbId?.toString() ??
      PROVIDER_ID_MAPPINGS.map(({ key }) => contentId[key]).find(Boolean);
    if (!id) return null;

    const dbContentAndProvider = await ProviderService.getContentAndProvider(
      type,
      contentId,
    );
    if (!dbContentAndProvider) return null;

    const dbProviderContent = dbContentAndProvider.providerContent;
    const dbContent: ContentDetail = {
      id,
      title: dbContentAndProvider.title,
      year: dbContentAndProvider.year,
      type,
    };

    const resolvedImdbId = dbContentAndProvider.imdbId ?? imdbId;
    const resolvedTmdbId = dbContentAndProvider.tmdbId
      ? parseInt(dbContentAndProvider.tmdbId, 10)
      : tmdbId;
    const resolvedTvdbId = dbContentAndProvider.tvdbId
      ? parseInt(dbContentAndProvider.tvdbId, 10)
      : tvdbId;

    if (resolvedImdbId) dbContent.imdbId = resolvedImdbId;
    if (resolvedTmdbId !== undefined && Number.isFinite(resolvedTmdbId)) {
      dbContent.tmdbId = resolvedTmdbId;
    }
    if (resolvedTvdbId !== undefined && Number.isFinite(resolvedTvdbId)) {
      dbContent.tvdbId = resolvedTvdbId;
    }

    // Preserve explicit caller season unless a matched provider title specifies an explicit season
    let targetSeason = season;
    for (const { provider, key } of PROVIDER_ID_MAPPINGS) {
      const externalId = contentId[key];
      if (!externalId) continue;
      dbContent[key] = externalId;
      const matched = dbProviderContent.find(
        (pc) => pc.provider === provider && pc.externalId === externalId,
      );
      if (matched) {
        const extracted = extractTitle(matched.title);
        if (extracted.season !== undefined) {
          targetSeason = extracted.season;
        }
      }
    }

    for (const pc of dbProviderContent) {
      const key = PROVIDER_TO_KEY.get(pc.provider as Provider);
      if (!key || dbContent[key]) continue;
      const extractedSeason = extractTitle(pc.title).season ?? 1;
      if (extractedSeason === targetSeason) {
        dbContent[key] = pc.externalId;
      }
    }

    return dbContent;
  }

  /**
   * Look up existing content by TMDB ID or insert a new content row and return its content ID.
   */
  static async saveContentByTmdb(
    detail: ContentDetail,
    type: ContentType,
  ): Promise<string | null> {
    const tmdbId = detail.tmdbId?.toString() || detail.id;
    if (!tmdbId) return null;
    const existing = await getContentByTmdb(tmdbId, type);
    if (existing) return existing.id;
    const contentId = uuidv7();
    await upsertContent(contentId, detail, TTL_MS.content);
    return contentId;
  }

  /**
   * Shared catalog item enrichment: resolves poster via TMDB/RPDB/ERDB/XRDB,
   * optionally persists content + provider_content to DB, applies NSFW mask,
   * and builds a Stremio MetaDetail preview.
   */
  static async buildCatalogPreview(
    input: CatalogPreviewInput,
    config: UserConfig,
  ): Promise<MetaDetail> {
    const {
      provider,
      externalId,
      prefix,
      title,
      type,
      sitePoster,
      year,
      tmdbDetail,
      tmdbIdOverride,
      saveToDb = true,
      isNsfw = false,
      nsfwThumbnail,
      includeBackground = false,
    } = input;

    const providerContentId = `${prefix}:${externalId}`;
    let id = providerContentId;
    let poster = sitePoster;
    let contentId: string | null = null;

    if (tmdbDetail) {
      const resolvedTmdbId =
        tmdbIdOverride ?? tmdbDetail.tmdbId?.toString() ?? tmdbDetail.id;
      const metaId = tmdbDetail.imdbId ?? resolvedTmdbId;
      if (metaId) {
        const posterParam: PosterParam = {
          prefix: tmdbDetail.imdbId ? Prefix.IMDB : Prefix.TMDB,
          id: metaId,
          imdbId: tmdbDetail.imdbId,
          tmdbId: resolvedTmdbId,
          type,
          fallbackUrl: tmdbDetail.thumbnail || sitePoster,
        };
        poster = await getPosterUrl(posterParam, config);
        if (tmdbDetail.imdbId) {
          id = getMetaId(config, providerContentId, tmdbDetail.imdbId);
        }
      }
      if (saveToDb) {
        contentId = await ProviderService.saveContentByTmdb(
          tmdbIdOverride ? { ...tmdbDetail, id: tmdbIdOverride } : tmdbDetail,
          type,
        );
      }
    }

    if (saveToDb) {
      const resolvedYear =
        year && Number.isFinite(year)
          ? year
          : tmdbDetail?.year && Number.isFinite(tmdbDetail.year)
            ? tmdbDetail.year
            : new Date().getFullYear();
      await upsertProviderContent({
        id: `${provider}:${externalId}`,
        contentId,
        title,
        ttl: TTL_MS.provider,
        provider,
        externalId,
        image: sitePoster || null,
        year: resolvedYear,
        type,
      });
    }

    if (!config.nsfw && isNsfw && nsfwThumbnail) {
      poster = nsfwThumbnail;
    }

    const meta: MetaDetail = { id, type, name: title, poster };
    if (includeBackground) {
      meta.background = sitePoster;
    }
    if (type === "movie") {
      meta.behaviorHints = {
        defaultVideoId: `${providerContentId}:1:1`,
      };
    }
    return meta;
  }

  static async syncContentAndProvider(
    content: ContentDetail,
    id: string,
    provider: Provider,
  ) {
    const tmdbDetail = await tmdb.searchDetail(
      content.title,
      content.type,
      content.year,
    );
    if (!tmdbDetail) return;

    const contentId = await ProviderService.saveContentByTmdb(
      tmdbDetail,
      content.type,
    );
    if (!contentId) return;

    const image = content.thumbnail ?? tmdbDetail.thumbnail ?? null;
    await upsertProviderContent({
      id: `${provider}:${id}`,
      contentId,
      title: content.title,
      ttl: null,
      provider,
      externalId: id.toString(),
      image,
      year: content.year,
      type: content.type,
    });
  }
}

export default ProviderService;
