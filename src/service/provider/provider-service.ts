import { ContentType } from "@stremio-addon/sdk";
import {
  getContentByTmdb,
  isFresh,
  getContentJoinProviderById,
  getCountProviderContent,
  getProviderContentsById,
  upsertContentByTmdb,
  upsertProviderContent,
} from "../../db/queries.js";
import { extractCount } from "../../db/query/helpers.js";
import { Prefix } from "../../lib/manifest.js";
import { ContentDetail, ContentId } from "../../source/meta.js";
import { writes } from "../background/queue.js";
import type { ProviderContentInsert } from "../../db/schema/provider_content.js";
import { Provider } from "../../source/provider.js";
import { tmdb } from "../../source/tmdb.js";
import { createSingleflight } from "../../utils/concurrency.js";
import { TTL_MS } from "../../utils/cache.js";
import { ENV } from "../../utils/env.js";
import { extractTitle, safeParseYear } from "../../utils/format.js";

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

const syncing = createSingleflight();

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
      altTitle?: string | null;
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

    if (dbContentAndProvider.altTitle)
      dbContent.altTitle = dbContentAndProvider.altTitle;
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

  static saveMetadata(
    row: ProviderContentInsert,
    detail: ContentDetail | null,
  ) {
    if (!ENV.DATABASE_ENABLED) return;
    writes.enqueue("write", `meta:${row.id}`, async () => {
      const contentId = detail?.tmdbId
        ? await ProviderService.saveContentByTmdb(detail, row.type)
        : null;
      await upsertProviderContent({ ...row, contentId });
    });
  }

  static enqueueSync(
    content: ContentDetail,
    id: string,
    provider: Provider,
    kind: "content" | "stream" | "subtitles",
    afterParent?: () => Promise<unknown>,
  ) {
    if (!ENV.DATABASE_ENABLED) return;
    const snapshot = { ...content };
    const parent = `${provider}:${content.type}:${id}`;
    const key =
      kind === "content"
        ? parent
        : `${kind}:${parent}:${content.season ?? 1}:${content.episode ?? 1}`;
    writes.enqueue("write", key, async () => {
      await syncing(parent, () =>
        ProviderService.syncContentAndProvider(snapshot, id, provider),
      );
      await afterParent?.();
    });
  }

  static async syncContentAndProvider(
    content: ContentDetail,
    id: string,
    provider: Provider,
  ) {
    if (!ENV.DATABASE_ENABLED) return;

    const existing = content.tmdbId
      ? await getContentByTmdb(String(content.tmdbId), content.type)
      : null;
    const known = existing && isFresh(existing) ? existing : null;
    const detail = known
      ? null
      : content.tmdbId
        ? (tmdb.cachedPreview(content.tmdbId, content.type) ?? content)
        : await tmdb.searchPreview(
            content.title,
            content.type,
            (content.season ?? 1) > 1 ? undefined : content.year,
          );
    const contentId =
      known?.id ??
      (detail?.tmdbId
        ? await ProviderService.saveContentByTmdb(detail, content.type)
        : null);
    const image =
      content.thumbnail ?? detail?.thumbnail ?? known?.poster ?? null;
    await upsertProviderContent({
      id: `${provider}:${id}`,
      contentId,
      title: content.title,
      ttl: null,
      provider,
      externalId: id.toString(),
      image,
      year: safeParseYear(content.year || detail?.year),
      type: content.type,
    });
  }
}

export default ProviderService;
