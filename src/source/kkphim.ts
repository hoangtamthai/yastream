import { Stream } from "@stremio-addon/sdk";
import { UserConfig } from "../lib/manifest.js";
import { axiosGet } from "../utils/axios.js";
import { handleProviderError } from "../utils/error.js";
import { formatStreamTitle } from "../utils/format.js";
import { limitValidity, markIncomplete } from "../utils/operation.js";
import { urlExpiry } from "../service/resource/provider-results.js";
import { optionalStreamInfo } from "../utils/info.js";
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
  movie?: PhimMovie;
  episodes?: PhimServer[];
}

export class KkphimScraper extends PhimBaseProvider {
  readonly baseUrl = "https://phimapi.com";

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    try {
      const { title, type, year, season, episode, tmdbId } = content;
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

      const episodeEntries: Array<{
        item: PhimEpisodeItem;
        index: number;
        serverName?: string;
      }> = [];
      for (let i = 0; i < data.episodes.length; i++) {
        const server = data.episodes[i];
        const matched = this.findEpisodeItem(server, type, episode);
        if (matched?.link_m3u8) {
          episodeEntries.push({
            item: matched,
            index: i,
            ...(server?.server_name ? { serverName: server.server_name } : {}),
          });
        }
      }
      if (episodeEntries.length === 0) return [];

      const name = data.movie?.name || title;
      const settled = await Promise.allSettled(
        episodeEntries.map(async ({ item, index, serverName }) => {
          const link = item.link_m3u8;
          limitValidity(urlExpiry(link));
          // Probe original upstream URL instead of user-supplied MediaFlowProxy URL
          const info = config.info ? optionalStreamInfo(link) : undefined;
          const proxyLink = getMediaflowproxyM3u8Url(link, config);
          const label =
            serverName ||
            ["Phụ đề", "Thuyết Minh"][index] ||
            `Server ${index + 1}`;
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
              bingeGroup: `${this.displayName}-${index}`,
              filename: `${formatTitle}-${this.name}`,
            },
          };
          return stream;
        }),
      );

      if (settled.some((result) => result.status === "rejected"))
        markIncomplete();
      const streams = settled
        .filter(
          (r): r is PromiseFulfilledResult<Stream> => r.status === "fulfilled",
        )
        .map((r) => r.value);

      return streams;
    } catch (error) {
      handleProviderError(
        error,
        this.logger,
        `Failed to get streams ${content.title}`,
      );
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
    const detailUrl = `${this.baseUrl}/phim/${encodeURIComponent(slug)}`;
    this.logger.log(`GET detail | ${detailUrl}`);
    return await axiosGet<KkphimShowResponse>(detailUrl);
  }
}
