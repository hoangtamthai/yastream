import { Stream } from "@stremio-addon/sdk";
import { UserConfig } from "../lib/manifest.js";
import { axiosGet } from "../utils/axios.js";
import { cache } from "../utils/cache.js";
import { handleError } from "../utils/error.js";
import { formatStreamTitle } from "../utils/format.js";
import { probeStreamInfo } from "../utils/info.js";
import { ContentDetail } from "./meta.js";
import { PhimBaseProvider, PhimMovie, PhimServer } from "./phim-base.js";

interface OphimDetailResponse {
  data?: {
    item?: PhimMovie & { episodes?: PhimServer[] };
  };
}

export class OphimScraper extends PhimBaseProvider {
  readonly baseUrl = "https://ophim1.com";

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    try {
      const { title, type, year, season, episode, id } = content;
      const streamKey = `streams:${type}:${this.name}:${id}:${title}:${season}:${episode}:${config.info}`;
      const cacheStreams = cache.get(streamKey);
      if (cacheStreams) return cacheStreams;

      const data = await this.searchTitle(title, year, season);
      const item = data?.data?.item;
      if (!item?.episodes?.length) return [];

      const episodeDetail = this.findEpisodeItem(
        item.episodes[0],
        type,
        episode,
      );
      const url = episodeDetail?.link_m3u8;
      if (!url) return [];

      this.logger.log(`Stream Url | ${url}`);
      const info = config.info ? await probeStreamInfo(url) : undefined;
      const formatTitle = formatStreamTitle(
        item.name,
        year,
        season,
        episode,
        info,
      );
      const streams: Stream[] = [
        {
          name: this.displayName,
          description: formatTitle,
          url,
          behaviorHints: {
            notWebReady: true,
            bingeGroup: this.displayName,
            filename: `${formatTitle}-${this.name}`,
          },
        },
      ];
      cache.set(streamKey, streams, 8 * 60 * 60 * 1000);
      return streams;
    } catch (error) {
      handleError(error, this.logger, `Failed to get streams ${content.title}`);
      return [];
    }
  }

  async searchTitle(
    title: string,
    year?: number,
    season?: number,
  ): Promise<OphimDetailResponse | null> {
    const slug = await this.searchMatchedSlug(title, year, season);
    if (!slug) return null;
    const detailUrl = `${this.baseUrl}/v1/api/phim/${slug}`;
    this.logger.log(`GET detail | ${detailUrl}`);
    return await axiosGet<OphimDetailResponse>(detailUrl);
  }
}
