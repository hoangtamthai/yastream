import { ContentType, MetaDetail } from "@stremio-addon/sdk";
import {
  getContentJoinProviderById,
  getCountProviderContent,
  getProviderContentsById,
  upsertContentByTmdb,
  upsertProviderContent,
} from "../../db/queries.js";
import { extractCount } from "../../db/query/helpers.js";
import { getMetaId, Prefix, UserConfig } from "../../lib/manifest.js";
import { ContentDetail, ContentId } from "../../source/meta.js";
import { getPosterUrl } from "../../source/poster/poster.js";
import { Provider } from "../../source/provider.js";
import { tmdb } from "../../source/tmdb.js";
import { TTL_MS } from "../../utils/cache.js";
import { ENV } from "../../utils/env.js";
import { handleError } from "../../utils/error.js";
import { extractTitle, safeParseYear } from "../../utils/format.js";
import { Logger } from "../../utils/logger.js";

const logger = new Logger("PROVIDER");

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
  | "anikotoId"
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
  { provider: Provider.ANIKOTO, prefix: Prefix.ANIKOTO, key: "anikotoId" },
  { provider: Provider.MKVDRAMA, prefix: Prefix.MKVDRAMA, key: "mkvdramaId" },
];

const PROVIDER_TO_KEY = new Map<Provider, ProviderIdKey>(
  PROVIDER_ID_MAPPINGS.map(({ provider, key }) => [provider, key]),
);

function hasProviderContents<T extends { providerContent?: unknown[] }>(
  record: T | null | undefined,
): record is T & { providerContent: NonNullable<T["providerContent"]> } {
  return Boolean(
    record && record.providerContent && record.providerContent.length > 0,
  );
}

class ProviderService {
  static async getTotalProviderContent() {
    return extractCount(await getCountProviderContent());
  }

  static async getSameProviderContent(id: string) {
    const pc = await getProviderContentsById(id);
    const record = pc?.content;
    return hasProviderContents(record) ? record : null;
  }

  static async getProviderContentWithParent(id: string) {
    return await getProviderContentsById(id);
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

  static buildContentDetailFromRecord(
    dbContentAndProvider: {
      title: string;
      year: number;
      imdbId: string | null;
      tmdbId: string | null;
      tvdbId: string | null;
      providerContent: Array<{
        provider: string;
        externalId: string;
        title: string;
      }>;
    },
    type: ContentType,
    contentId: ContentId,
    season: number,
  ): ContentDetail | null {
    const { imdbId, tmdbId, tvdbId } = contentId;
    const id =
      imdbId ??
      tmdbId?.toString() ??
      tvdbId?.toString() ??
      PROVIDER_ID_MAPPINGS.map(({ key }) => contentId[key]).find(Boolean);
    if (!id) return null;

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

  static async getDbContent(
    type: ContentType,
    contentId: ContentId,
    season: number,
  ): Promise<ContentDetail | null> {
    const dbContentAndProvider = await ProviderService.getContentAndProvider(
      type,
      contentId,
    );
    if (!dbContentAndProvider) return null;
    return ProviderService.buildContentDetailFromRecord(
      dbContentAndProvider,
      type,
      contentId,
      season,
    );
  }

  /**
   * Atomically upsert content by (tmdbId, type) and return its authoritative DB content ID.
   */
  static async saveContentByTmdb(
    detail: ContentDetail,
    _type: ContentType,
  ): Promise<string | null> {
    return await upsertContentByTmdb(detail, TTL_MS.content);
  }

  /**
   * Shared catalog item enrichment: resolves poster via TMDB/RPDB/ERDB/XRDB/custom,
   * optionally persists content + provider_content to DB in parallel, applies NSFW mask,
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
    const useNsfwMask = !config.nsfw && isNsfw && Boolean(nsfwThumbnail);

    const resolvedTmdbId = tmdbDetail
      ? (tmdbIdOverride ?? tmdbDetail.tmdbId?.toString() ?? tmdbDetail.id)
      : tmdbIdOverride;
    const metaId = tmdbDetail?.imdbId ?? resolvedTmdbId;

    if (tmdbDetail?.imdbId) {
      id = getMetaId(config, providerContentId, tmdbDetail.imdbId);
    }

    const posterPromise: Promise<string> = useNsfwMask
      ? Promise.resolve(nsfwThumbnail!)
      : tmdbDetail && metaId
        ? getPosterUrl(
            {
              prefix: tmdbDetail.imdbId ? Prefix.IMDB : Prefix.TMDB,
              id: metaId,
              imdbId: tmdbDetail.imdbId,
              tmdbId: resolvedTmdbId,
              type,
              fallbackUrl: tmdbDetail.thumbnail || sitePoster,
            },
            config,
          )
        : Promise.resolve(sitePoster);

    const dbPromise = (async () => {
      if (!saveToDb || !ENV.DATABASE_ENABLED) return;
      try {
        let contentId: string | null = null;
        if (tmdbDetail) {
          const overrideNum = tmdbIdOverride
            ? Number(tmdbIdOverride)
            : undefined;
          const detailToSave = tmdbIdOverride
            ? {
                ...tmdbDetail,
                id: tmdbIdOverride,
                ...(overrideNum && Number.isFinite(overrideNum)
                  ? { tmdbId: overrideNum }
                  : {}),
              }
            : tmdbDetail;
          contentId = await ProviderService.saveContentByTmdb(detailToSave, type);
        }
        const resolvedYear = safeParseYear(year ?? tmdbDetail?.year);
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
      } catch (error) {
        handleError(
          error,
          logger,
          `Failed catalog DB sync (${provider}:${externalId})`,
        );
      }
    })();

    const [poster] = await Promise.all([posterPromise, dbPromise]);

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
    if (!ENV.DATABASE_ENABLED) return;

    const tmdbDetail = content.tmdbId
      ? await tmdb.getDetailTmdb(content.tmdbId.toString(), content.type)
      : await tmdb.searchDetail(content.title, content.type, content.year);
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
      year: safeParseYear(content.year ?? tmdbDetail.year),
      type: content.type,
    });
  }
}

export default ProviderService;
