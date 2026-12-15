import { Subtitle } from "@stremio-addon/sdk";
import {
  deleteSubtitle,
  getCountSubtitles,
  getSubtitle,
  getSubtitlesJoinProvider,
  upsertSubtitles,
} from "../../db/queries.js";
import { extractCount } from "../../db/query/helpers.js";
import { SubtitleInsert } from "../../db/schema/subtitle.js";
import { cache, TTL_MS } from "../../utils/cache.js";
import { API, SUBTITLES } from "../../utils/constant.js";
import { getOrigin } from "../../utils/domain.js";

class SubtitleService {
  static async getSubtitle(id: string) {
    const cacheKey = `subtitle:service:${id}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const subtitle = await getSubtitle(id);
    if (!subtitle) return undefined;
    cache.set(cacheKey, subtitle, TTL_MS.stream);
    return subtitle;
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
    );
    if (!rows || rows.length === 0) return [];

    const now = Date.now();
    const subtitles: Subtitle[] = [];
    for (const row of rows) {
      const ttl = row.subtitle.ttl ?? 0;
      const isExpired = row.subtitle.updatedAt.getTime() + ttl < now;
      if (checkTTL && isExpired) continue;

      const url = row.subtitle.subtitle
        ? SubtitleService.getSubtitleUrl(row.subtitle.id)
        : row.subtitle.url;
      subtitles.push({
        id: row.subtitle.id,
        label: row.provider_content.provider,
        lang: row.subtitle.lang,
        url,
      });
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
    if (newSubtitles.length === 0) return;

    const savedRows = await getSubtitlesJoinProvider(
      `${name}:${id}`,
      season,
      episode ?? 1,
    );
    const savedByLang = new Map(
      savedRows.map((row) => [row.subtitle.lang, row.subtitle]),
    );

    const staleIds: string[] = [];
    const processedRows = newSubtitles.map((row) => {
      const existing = savedByLang.get(row.lang);
      if (!existing) {
        return row;
      }
      if (existing.url === row.url) {
        return {
          ...row,
          id: existing.id,
          ttl: TTL_MS.stream * 2,
        };
      }
      staleIds.push(existing.id);
      return row;
    });

    if (staleIds.length > 0) {
      await Promise.all(staleIds.map((staleId) => deleteSubtitle(staleId)));
    }
    await upsertSubtitles(processedRows);
  }
}

export default SubtitleService;
