import { Stream } from "@stremio-addon/sdk";
import { UserConfig } from "../lib/manifest.js";
import { axiosGet } from "../utils/axios.js";
import { cache } from "../utils/cache.js";
import { hashMD5 } from "../utils/crypto.js";
import { handleError } from "../utils/error.js";
import { formatStreamTitle } from "../utils/format.js";
import { probeStreamInfo } from "../utils/info.js";
import { CountryCode, iso639FromCountryCode } from "../utils/language.js";
import { getMediaflowproxyM3u8Url } from "../utils/mediaflowproxy.js";
import { ContentDetail } from "./meta.js";
import {
  PhimBaseProvider,
  PhimEpisodeItem,
  PhimMovie,
  PhimServer,
} from "./phim-base.js";

interface KkphimShowResponse {
  status: boolean;
  movie: PhimMovie;
  episodes: PhimServer[];
}

export class KkphimScraper extends PhimBaseProvider {
  readonly baseUrl = "https://phimapi.com";

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    try {
      const { title, type, year, season, episode, tmdbId } = content;
      const proxyHash = hashMD5(`${config.mfpUrl}:${config.mfpPass}`);
      const streamKey = `streams:${type}:${this.name}:${title}:${year}:${season}:${episode}:${config.info}:${proxyHash}`;
      const cacheStreams = cache.get(streamKey);
      if (cacheStreams) return cacheStreams;

      let data: KkphimShowResponse | null = null;
      if (tmdbId) {
        const url = `${this.baseUrl}/tmdb/${type === "series" ? "tv" : "movie"}/${tmdbId}`;
        this.logger.log(`GET tmdbId | ${url}`);
        data = await axiosGet<KkphimShowResponse>(url);
      }
      if (!data?.status) {
        data = await this.searchTitle(title, year, season);
      }
      if (!data?.episodes?.length) return [];

      const episodeEntries: Array<{ item: PhimEpisodeItem; index: number }> = [];
      for (let i = 0; i < Math.min(data.episodes.length, 2); i++) {
        const matched = this.findEpisodeItem(data.episodes[i], type, episode);
        if (matched?.link_m3u8) {
          episodeEntries.push({ item: matched, index: i });
        }
      }
      if (episodeEntries.length === 0) return [];

      const name = data.movie.name;
      const streams = await Promise.all(
        episodeEntries.map(async ({ item, index }) => {
          const link = item.link_m3u8;
          this.logger.log(`Stream Url | ${link}`);
          const proxyLink = getMediaflowproxyM3u8Url(link, config);
          const info = config.info ? await probeStreamInfo(proxyLink) : undefined;
          const label = index === 0 ? "Phụ đề" : "Thuyết Minh";
          const formatTitle = formatStreamTitle(
            `${name} | ${label}`,
            year,
            season,
            episode,
            info,
          );
          const stream: Stream = {
            name: this.displayName,
            description: formatTitle,
            url: proxyLink,
            behaviorHints: {
              countryWhitelist: [iso639FromCountryCode(CountryCode.vi)],
              notWebReady: true,
              bingeGroup: `${this.displayName}-${index === 0 ? "subtitle" : "voiceover"}`,
              filename: `${formatTitle}-${this.name}`,
            },
          };
          return stream;
        }),
      );
      if (streams.length > 0) {
        cache.set(streamKey, streams, 8 * 60 * 60 * 1000);
      }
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
  ): Promise<KkphimShowResponse | null> {
    const slug = await this.searchMatchedSlug(title, year, season);
    if (!slug) return null;
    const detailUrl = `${this.baseUrl}/phim/${slug}`;
    this.logger.log(`GET detail | ${detailUrl}`);
    return await axiosGet<KkphimShowResponse>(detailUrl);
  }
}
