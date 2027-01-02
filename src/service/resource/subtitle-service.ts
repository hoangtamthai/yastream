import { Subtitle } from "@stremio-addon/sdk";
import { primaryDb } from "../../db/drizzle.js";
import {
  deleteSubtitles,
  getCountSubtitles,
  getSubtitle,
  getSubtitlesForSync,
  getSubtitlesJoinProvider,
  upsertSubtitles,
} from "../../db/queries.js";
import { extractCount, onCacheReadError } from "../../db/query/helpers.js";
import { SubtitleInsert } from "../../db/schema/subtitle.js";
import { cache, TTL_MS } from "../../utils/cache.js";
import { API, SUBTITLES } from "../../utils/constant.js";
import { limitValidity } from "../../utils/operation.js";
import { urlExpiry } from "../../utils/url-validation.js";
import { getOrigin } from "../../utils/domain.js";
import { writes } from "../background/queue.js";

class SubtitleService {
  static async getSubtitle(id: string) {
    const cacheKey = `subtitle:service:${id}`;
    const cached = cache.get(cacheKey);
    if (cached) {
      return cached as NonNullable<Awaited<ReturnType<typeof getSubtitle>>>;
    }

    const row = await getSubtitle(id);
    if (!row) return undefined;
    cache.set(cacheKey, row, TTL_MS.stream);
    return row;
  }

  /**
   * Select only subtitles that are not expired.
   */
  static async getSubtitlesFromDb(
    providerContentId: string,
    season: number,
    episode: number,
    checkTTL = true,
  ): Promise<Subtitle[]> {
    const rows = await getSubtitlesJoinProvider(
      providerContentId,
      season ?? 1,
      episode ?? 1,
    ).catch(onCacheReadError);
    if (!rows || rows.length === 0) return [];

    const now = Date.now();
    const subtitles: Subtitle[] = [];
    const deadIds: string[] = [];
    for (const row of rows) {
      const expiry = row.hasSubtitle ? Infinity : urlExpiry(row.subtitle.url);
      if (expiry <= now) {
        deadIds.push(row.subtitle.id);
        continue;
      }
      const ttl = row.subtitle.ttl;
      const isExpired =
        ttl !== null && row.subtitle.updatedAt.getTime() + ttl <= now;
      if (checkTTL && isExpired) continue;
      limitValidity(
        Math.min(
          expiry,
          ttl === null ? Infinity : row.subtitle.updatedAt.getTime() + ttl,
        ),
      );

      const url = row.hasSubtitle
        ? SubtitleService.getSubtitleUrl(row.subtitle.id)
        : row.subtitle.url;
      subtitles.push({
        id: row.subtitle.id,
        label: row.provider_content.provider,
        lang: row.subtitle.lang,
        url,
      });
    }
    if (deadIds.length > 0) {
      const uniqueDeadIds = Array.from(new Set(deadIds)).sort();
      for (const deadId of uniqueDeadIds) {
        cache.delete(`subtitle:service:${deadId}`);
      }
      const deleteKey = `delete:subtitles:${uniqueDeadIds.join(",")}`;
      writes.enqueue("write", deleteKey, () => deleteSubtitles(uniqueDeadIds));
    }
    return subtitles;
  }

  static getSubtitleUrl(id: string) {
    return `${getOrigin()}/${API}/${SUBTITLES}/${id}.vtt`;
  }

  static async getTotalSubtitles() {
    return extractCount(await getCountSubtitles());
  }

  static async syncSubtitles(
    newSubtitles: SubtitleInsert[],
    name: string,
    id: string,
    episode?: number,
    season: number = 1,
  ) {
    if (newSubtitles.length === 0 || !primaryDb) return;

    const savedRows = await getSubtitlesForSync(
      `${name}:${id}`,
      season,
      episode ?? 1,
    );
    const savedByLang = new Map(savedRows.map((row) => [row.lang, row]));

    const staleIds = new Set<string>();
    const invalidatedIds = new Set<string>();
    const processedRows = newSubtitles.map((row) => {
      const existing = savedByLang.get(row.lang);
      if (!existing) {
        return row;
      }
      if (existing.url === row.url) {
        invalidatedIds.add(existing.id);
        return {
          ...row,
          id: existing.id,
          subtitle: row.subtitle ?? existing.subtitle,
          ttl: TTL_MS.stream * 2,
        };
      }
      staleIds.add(existing.id);
      invalidatedIds.add(existing.id);
      return row;
    });

    for (const row of processedRows) {
      if (row.subtitle) continue;
      const expiresAt = urlExpiry(row.url);
      if (Number.isFinite(expiresAt)) {
        row.ttl = Math.max(
          0,
          Math.min(row.ttl ?? Infinity, expiresAt - Date.now()),
        );
      }
    }

    const staleList = Array.from(staleIds);
    await primaryDb.transaction(async (tx) => {
      if (staleList.length > 0) {
        await deleteSubtitles(staleList, tx);
      }
      await upsertSubtitles(processedRows, tx);
    });

    for (const invalidatedId of invalidatedIds) {
      cache.delete(`subtitle:service:${invalidatedId}`);
    }
  }
}

export default SubtitleService;
