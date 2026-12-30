import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  MetaVideo,
  Stream,
  Subtitle,
} from "@stremio-addon/sdk";
import { uuidv7 } from "uuidv7";
import { upsertProviderContent } from "../db/queries.js";
import { SubtitleInsert } from "../db/schema/subtitle.js";
import { Prefix, UserConfig } from "../lib/manifest.js";
import ProviderService from "../service/provider/provider-service.js";
import SubtitleService from "../service/resource/subtitle-service.js";
import { axiosGet } from "../utils/axios.js";
import { cache, TTL_MS } from "../utils/cache.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { ENV } from "../utils/env.js";
import {
  handleError,
  MatchingError,
  OnetouchDetailError,
  OnetouchEpisodeError,
  OnetouchSearchError,
} from "../utils/error.js";
import {
  extractTitle,
  formatStreamTitle,
  safeParseYear,
} from "../utils/format.js";
import { matchTitle } from "../utils/fuse.js";
import { probeStreamInfo, sanitizeRequestHeaders } from "../utils/info.js";
import { CountryCode, iso639FromCountryCode } from "../utils/language.js";
import { isSafePublicUrl } from "../utils/url-validation.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider } from "./provider.js";
import { tmdb } from "./tmdb.js";

interface OnetouchtvTop {
  result: {
    day: OnetouchtvPreview[];
    week: OnetouchtvPreview[];
    month: OnetouchtvPreview[];
  };
}
interface OnetouchtvHome {
  result: {
    recents: OnetouchtvPreview[];
    randomSlideShow: OnetouchtvPreview[];
  };
}
interface OnetouchtvSearch {
  result: OnetouchtvPreview[];
}

interface OnetouchtvPreview {
  id: string;
  title: string;
  year: string;
  description: string;
  country: string;
  genres: string[];
  image: string;
  otherTitles: string[];
}

interface OnetouchtvDetail {
  result: {
    id: string;
    episode: string;
    title: string;
    otherTitles: string[];
    year: string;
    description: string;
    genres: string[];
    image: string;
    episodes: OnetouchtvEpisodePreview[];
  };
}
interface OnetouchtvEpisodePreview {
  episode: string;
  identifier: string;
  playId: string;
  id: string;
  isSub: boolean;
}
interface OnetouchtvSource {
  type: string;
  headers?: Record<string, string>;
  contentId: string;
  id: string;
  name: string;
  quality: string;
  url: string;
}
interface OnetouchtvEpisode {
  result: {
    sources: OnetouchtvSource[];
    track: OnetouchtvSubtitle[];
  };
}
interface OnetouchtvSubtitle {
  file: string;
  label: string;
  name: string;
}

const ONETOUCHTV_CATALOG: Record<string, string> = {
  Popular: "popular",
  Chinese: "chinese",
  Korean: "korean",
  Thai: "thai",
};

const ONETOUCHTV_LANGUAGE: Record<string, CountryCode> = {
  English: CountryCode.en,
  Türk: CountryCode.tr,
  Española: CountryCode.es,
  中文: CountryCode.zh,
  繁体中文: CountryCode.zh,
  Arabic: CountryCode.ar,
  Hindi: CountryCode.hi,
  "Tiếng Việt": CountryCode.vi,
  Deutsch: CountryCode.de,
  Français: CountryCode.fr,
  Indonesia: CountryCode.id,
  Italian: CountryCode.it,
  اُردُو: CountryCode.ur,
  日本語: CountryCode.ja,
  한국어: CountryCode.ko,
  Português: CountryCode.pt,
  ខ្មែរ: CountryCode.km,
  "По-русски": CountryCode.ru,
  Romanian: CountryCode.ro,
  Melayu: CountryCode.ms,
  ภาษาไทย: CountryCode.th,
  Русский: CountryCode.ru,
  မြန်မာ: CountryCode.my,
  Burmese: CountryCode.my,
  Myanmar: CountryCode.my,
  Filipino: CountryCode.tl,
  বাংলা: CountryCode.bn,
  ਪੰਜਾਬੀ: CountryCode.pa,
};

export const ONETOUCHTV_HOST = Buffer.from(
  "YWFwYW5lbC5kZXZjb3JwLm1l",
  "base64",
).toString("utf-8");

function fixOnetouchImage(image?: string): string {
  return image
    ? image.replace("image-7wk.pages.dev", "image-v1.pages.dev")
    : "";
}

export class OnetouchtvScrapper extends BaseProvider {
  supportedPrefix: Prefix[] = [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.KISSKH,
    Prefix.KISSBAE,
    Prefix.ONETOUCHTV,
  ];
  baseUrl = Buffer.from("aHR0cHM6Ly9hcGkzLmRldmNvcnAubWU=", "base64").toString(
    "utf-8",
  );
  private onetouchTmdb = new Map([["172390-climax-2026", "241860"]]);

  async searchCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
  ): Promise<MetaPreview[]> {
    try {
      const { type, extra } = args;
      const search = extra.search;
      if (!search) return [];

      const searchResults = await this.searchTitle(
        search,
        undefined,
        undefined,
        false,
      );
      return await mapWithConcurrency(searchResults.result, 5, async (item) => {
        const tmdbIdOverride = this.onetouchTmdb.get(item.id);
        const { title, year } = extractTitle(item.title);
        const tmdbDetail = tmdbIdOverride
          ? await tmdb.getDetailTmdb(tmdbIdOverride, type)
          : await tmdb.searchCatalogDetail(item.title, type, {
              query: title,
              year,
            });
        return ProviderService.buildCatalogPreview(
          {
            provider: this.name,
            externalId: item.id,
            prefix: Prefix.ONETOUCHTV,
            title: item.title,
            type,
            sitePoster: fixOnetouchImage(item.image),
            year: safeParseYear(item.year),
            tmdbDetail,
            ...(tmdbIdOverride ? { tmdbIdOverride } : {}),
            saveToDb: false,
          },
          config,
        );
      });
    } catch (error) {
      handleError(error, this.logger, `Failed to search ${args.extra.search}`);
      return [];
    }
  }

  async getCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
  ): Promise<MetaPreview[]> {
    try {
      const { id, type, extra } = args;
      const [, , name] = id.split(".");
      const catalogType = ONETOUCHTV_CATALOG[name || "Popular"];
      if (!catalogType) return [];

      let filteredData: OnetouchtvPreview[] = [];
      if (catalogType === ONETOUCHTV_CATALOG["Popular"]) {
        const topUrl = `${this.baseUrl}/vod/top`;
        this.logger.log(`GET catalog | ${topUrl}`);
        const data = await axiosGet<OnetouchtvTop>(topUrl);
        filteredData = data?.result?.day ?? [];
      } else {
        const url = `${this.baseUrl}/vod/home`;
        this.logger.log(`GET catalog | ${url}`);
        const data = await axiosGet<OnetouchtvHome>(url);
        filteredData = (data?.result?.recents ?? []).filter(
          (item) => item.country === catalogType,
        );
      }

      const skip = extra.skip ?? 0;
      if (skip > 0) {
        filteredData = filteredData.slice(skip);
      }
      if (filteredData.length === 0) return [];

      return await mapWithConcurrency(filteredData, 5, async (item) => {
        const tmdbIdOverride = this.onetouchTmdb.get(item.id);
        const { title, year } = extractTitle(item.title);
        const tmdbDetail = tmdbIdOverride
          ? await tmdb.getDetailTmdb(tmdbIdOverride, type)
          : await tmdb.searchCatalogDetail(item.title, type, {
              query: title,
              year,
              country: name,
            });
        return ProviderService.buildCatalogPreview(
          {
            provider: this.name,
            externalId: item.id,
            prefix: Prefix.ONETOUCHTV,
            title: item.title,
            type,
            sitePoster: fixOnetouchImage(item.image),
            year: safeParseYear(item.year),
            tmdbDetail,
            ...(tmdbIdOverride ? { tmdbIdOverride } : {}),
            saveToDb: true,
            includeBackground: true,
          },
          config,
        );
      });
    } catch (error) {
      handleError(error, this.logger, `Failed to get catalog ${args.id}`);
      return [];
    }
  }

  async getMeta(
    content: ContentDetail,
    type: ContentType,
  ): Promise<MetaDetail | null> {
    try {
      const targetId = content.onetouchtvId || content.id;
      const detail = (await this.getDetail(targetId, type)).result;
      if (!detail) return null;

      let year = safeParseYear(detail.year);
      let releaseDate = `${year}-01-01T00:00:00.000Z`;

      const tmdbDetail = await tmdb.searchDetail(detail.title, type);
      let contentId: string | null = null;
      if (tmdbDetail) {
        detail.description = tmdbDetail.overview || detail.description;
        year = tmdbDetail.year;
        releaseDate = `${year}-01-01T00:00:00.000Z`;
        if (ENV.DATABASE_ENABLED) {
          contentId = await ProviderService.saveContentByTmdb(tmdbDetail, type);
        }
      }

      const image = fixOnetouchImage(detail.image);
      const background = tmdbDetail?.background || image;
      const seasonNum = content.season ?? 1;
      const episodes = detail.episodes ?? [];
      const videos: MetaVideo[] = episodes.map((ep, idx) => {
        const epNum = parseInt(ep.episode, 10);
        return {
          id: `${Prefix.ONETOUCHTV}:${detail.id}:${seasonNum}:${ep.episode}`,
          title: detail.title,
          released: releaseDate,
          season: seasonNum,
          episode: Number.isFinite(epNum) ? epNum : idx + 1,
          thumbnail: image,
          background,
        };
      });

      const metaId = `${Prefix.ONETOUCHTV}:${detail.id}`;
      const meta: MetaDetail = {
        id: metaId,
        type,
        name: detail.title,
        poster: image,
        background,
        description: detail.description,
        released: releaseDate,
        genres: detail.genres,
        videos,
      };

      if (ENV.DATABASE_ENABLED) {
        await upsertProviderContent({
          id: metaId,
          contentId,
          title: detail.title,
          ttl: null,
          provider: this.name,
          externalId: detail.id,
          image,
          year,
          type,
        });
      }
      return meta;
    } catch (error) {
      handleError(
        error,
        this.logger,
        `Failed to get meta for ${content.title}`,
      );
      return null;
    }
  }

  private findEpisodeData(
    episodes: OnetouchtvEpisodePreview[],
    episode?: number,
    type: ContentType = "series",
  ): OnetouchtvEpisodePreview | undefined {
    const target = (episode ?? 1).toString();
    const matched = episodes.find((ep) => ep.episode == target);
    if (matched) return matched;
    return type === "movie" ? episodes[0] : undefined;
  }

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    this.logger.log(`Stream | ${content.title} ${content.id}`);
    try {
      const { title, type, year, season, episode, id } = content;
      let onetouchtvId = content.onetouchtvId;
      const streamKey = `streams:${type}:${this.name}:${id}:${season}:${episode}:${config.info}`;
      const cacheStreams = cache.get(streamKey);
      if (cacheStreams) return cacheStreams;

      let detail: OnetouchtvDetail | null = null;
      if (onetouchtvId) {
        detail = await this.getDetail(onetouchtvId, type);
      } else {
        const search = await this.searchTitle(title, year, season);
        const searchResult = search.result[0];
        if (!searchResult) return [];
        detail = await this.getDetail(searchResult.id, type);
        onetouchtvId = searchResult.id;
      }
      if (!detail?.result) return [];

      // Sync DB asynchronously so it never blocks stream response latency
      void ProviderService.syncContentAndProvider(
        content,
        onetouchtvId.toString(),
        this.name,
      ).catch((err) => {
        handleError(err, this.logger, `Failed DB sync ${onetouchtvId}`);
      });

      const episodes = detail.result.episodes ?? [];
      const identifier = episodes[0]?.identifier;
      const episodeId = identifier || detail.result.id;
      const episodeData = this.findEpisodeData(episodes, episode, type);
      if (!episodeData) return [];

      const episodeParam = episodeData.playId || episode?.toString() || "1";
      const episodeDetail = await this.getEpisode(episodeId, episodeParam);
      const sources = episodeDetail.result?.sources ?? [];

      const settled = await Promise.allSettled(
        sources.map(async (source, index) => {
          const headers = sanitizeRequestHeaders(source.headers);
          const { url } = await this.getFinalPlaylist(source.url, headers);
          const info = config.info
            ? await probeStreamInfo(url, headers)
            : undefined;
          const formatTitle = formatStreamTitle(
            detail.result.title,
            year,
            season,
            episode,
            info,
          );
          const stream: Stream = {
            url,
            name: this.displayName,
            description: formatTitle,
            behaviorHints: {
              ...(headers ? { proxyHeaders: { request: headers } } : {}),
              notWebReady: true,
              bingeGroup: `${this.displayName}-${index}`,
              filename: `${formatTitle}-${this.name}`,
            },
          };
          return stream;
        }),
      );

      const streams = settled
        .filter((r): r is PromiseFulfilledResult<Stream> => r.status === "fulfilled")
        .map((r) => r.value);

      if (streams.length > 0) {
        cache.set(streamKey, streams, TTL_MS.stream);
      }
      return streams;
    } catch (error) {
      handleError(error, this.logger, `Fail to get streams ${content.title}`);
      return [];
    }
  }

  async getFinalPlaylist(
    url: string,
    headers?: Record<string, string>,
  ): Promise<{ playlist: string | null; url: string }> {
    if (url.includes("m3u8")) {
      let playlistUrl = url;
      let playlist: string | null = null;
      let attempts = 0;
      const maxAttempts = 2;
      while (attempts < maxAttempts) {
        if (!isSafePublicUrl(playlistUrl)) break;
        this.logger.log(`GET playlist | ${playlistUrl}`);
        playlist = await axiosGet<string>(
          playlistUrl,
          headers ? { headers } : undefined,
        );
        if (!playlist || !playlist.includes(ONETOUCHTV_HOST)) {
          break;
        }
        const lines = playlist.split(/\r?\n/);
        let lastStreamUrl: string | null = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i]?.trim();
          if (line && !line.startsWith("#")) {
            try {
              lastStreamUrl = new URL(line, playlistUrl).toString();
            } catch {
              lastStreamUrl = null;
            }
            break;
          }
        }
        if (!lastStreamUrl || !isSafePublicUrl(lastStreamUrl)) break;
        this.logger.log(`Playlist redirected to ${lastStreamUrl}`);
        playlistUrl = lastStreamUrl;
        attempts++;
      }
      if (playlist) {
        return { playlist, url: playlistUrl };
      }
    }
    return { playlist: null, url };
  }

  async getSubtitles(content: ContentDetail): Promise<Subtitle[]> {
    try {
      const { title, type, year, season, episode, id } = content;
      let onetouchtvId = content.onetouchtvId;
      const subtitleKey = `subtitles:${type}:${this.name}:${id}:${season}:${episode}`;
      const cachedSubtitles = cache.get(subtitleKey);
      if (cachedSubtitles) return cachedSubtitles;

      if (onetouchtvId) {
        const savedSubtitles = await SubtitleService.getSubtitlesFromDb(
          `${this.name}:${onetouchtvId}`,
          1,
          content.episode ?? 1,
        );
        if (savedSubtitles.length > 0) {
          cache.set(subtitleKey, savedSubtitles, TTL_MS.stream);
          return savedSubtitles;
        }
      } else {
        const search = await this.searchTitle(title, year, season);
        const searchResult = search.result[0];
        if (!searchResult) return [];
        onetouchtvId = searchResult.id;
      }

      const detail = await this.getDetail(onetouchtvId, type);
      const episodes = detail.result?.episodes ?? [];
      const episodeId = episodes[0]?.identifier || detail.result.id;
      const episodeData = this.findEpisodeData(episodes, episode, type);
      if (!episodeData) return [];

      const episodeParam = episodeData.playId || episode?.toString() || "1";
      const episodeDetail = await this.getEpisode(episodeId, episodeParam);

      const subtitles: Subtitle[] = (episodeDetail.result?.track ?? []).map(
        (source, index) => {
          const countryCode: CountryCode =
            ONETOUCHTV_LANGUAGE[source.name] || CountryCode.multi;
          const iso = iso639FromCountryCode(countryCode) || "mul";
          return {
            id: `${this.name}-${iso}-${index}`,
            url: source.file,
            lang: iso,
            label: `${this.name}`,
          };
        },
      );

      if (subtitles.length > 0) {
        cache.set(subtitleKey, subtitles, TTL_MS.stream);
        if (ENV.DATABASE_ENABLED) {
          const subtitleRows: SubtitleInsert[] = subtitles.map((sub) => ({
            ...sub,
            id: uuidv7(),
            season: "1",
            episode: episode?.toString() ?? "1",
            providerContentId: `${this.name}:${onetouchtvId}`,
            ttl: TTL_MS.stream,
          }));
          await SubtitleService.syncSubtitles(
            subtitleRows,
            this.name,
            onetouchtvId,
            episode,
          );
        }
      }
      return subtitles;
    } catch (error) {
      handleError(
        error,
        this.logger,
        `Failed to get subtitles ${content.title}`,
      );
      return [];
    }
  }

  async searchTitle(
    title: string,
    year?: number,
    season?: number,
    isFilter = true,
  ): Promise<OnetouchtvSearch> {
    const url = `${this.baseUrl}/vod/search?page=1&keyword=${encodeURIComponent(title)}`;
    this.logger.log(`GET search | ${url}`);
    const data = await axiosGet<OnetouchtvSearch>(url);
    if (!data) throw new OnetouchSearchError("Failed to get search results");
    const result = data.result ?? [];
    const details = isFilter ? matchTitle(result, title, year, season) : result;
    if (!details[0]) throw new MatchingError("No matching search results");
    return { result: details };
  }

  async getDetail(
    id: string,
    _type: ContentType = "series",
  ): Promise<OnetouchtvDetail> {
    const url = `${this.baseUrl}/vod/${encodeURIComponent(id)}/detail`;
    this.logger.log(`GET detail | ${url}`);
    const detailData = await axiosGet<OnetouchtvDetail>(url);
    if (!detailData?.result) {
      throw new OnetouchDetailError("Failed to get detail");
    }
    return detailData;
  }

  async getEpisode(id: string, episode: string): Promise<OnetouchtvEpisode> {
    const url = `${this.baseUrl}/vod/${encodeURIComponent(id)}/episode/${encodeURIComponent(episode)}`;
    this.logger.log(`GET episode detail | ${url}`);
    const detailData = await axiosGet<OnetouchtvEpisode>(
      url,
      undefined,
      TTL_MS.stream,
    );
    if (!detailData) {
      throw new OnetouchEpisodeError("Failed to get episode detail");
    }
    return detailData;
  }
}
