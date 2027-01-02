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
import { SubtitleInsert } from "../db/schema/subtitle.js";
import { Prefix, UserConfig } from "../lib/manifest.js";
import ProviderService from "../service/provider/provider-service.js";
import SubtitleService from "../service/resource/subtitle-service.js";
import {
  CHECK_TIMEOUT_MS,
  isValidHlsPlaylist,
  markStreamVerified,
} from "../service/resource/validate-link.js";
import { axiosGet } from "../utils/axios.js";
import { cache, TTL_MS } from "../utils/cache.js";
import { buildCatalogPage } from "../service/provider/catalog.js";
import { ENV } from "../utils/env.js";
import {
  handleProviderError,
  OnetouchDetailError,
  OnetouchEpisodeError,
  OnetouchSearchError,
} from "../utils/error.js";
import { formatStreamTitle, safeParseYear } from "../utils/format.js";
import { matchTitle } from "../utils/fuse.js";
import {
  confirmedMiss,
  limitValidity,
  markIncomplete,
} from "../utils/operation.js";
import {
  headerKey,
  Playlist,
  sanitizeRequestHeaders,
} from "../utils/info.js";
import { CountryCode, iso639FromCountryCode } from "../utils/language.js";
import {
  assertSafeMediaRedirect,
  isSafePublicUrl,
  urlExpiry,
} from "../utils/url-validation.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider, DeferCatalog } from "./provider.js";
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

  getKnownTmdbId(id: string) {
    return this.onetouchTmdb.get(id);
  }

  async searchCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
    defer?: DeferCatalog,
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
      return await buildCatalogPage(
        searchResults.result.map((item) => ({
          provider: this.name,
          externalId: item.id,
          prefix: Prefix.ONETOUCHTV,
          title: item.title,
          type,
          sitePoster: fixOnetouchImage(item.image),
          year: safeParseYear(item.year, 0),
          country: item.country,
          tmdbIdOverride: this.getKnownTmdbId(item.id),
          saveToDb: false,
          includeBackground: false,
          fallback: true,
        })),
        config,
        defer,
      );
    } catch (error) {
      handleProviderError(
        error,
        this.logger,
        `Failed to search ${args.extra.search}`,
      );
      return [];
    }
  }

  async getCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
    defer?: DeferCatalog,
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
        const data = await axiosGet<OnetouchtvTop>(
          topUrl,
          undefined,
          15 * 60_000,
        );
        filteredData = data?.result?.day ?? [];
      } else {
        const url = `${this.baseUrl}/vod/home`;
        this.logger.log(`GET catalog | ${url}`);
        const data = await axiosGet<OnetouchtvHome>(
          url,
          undefined,
          15 * 60_000,
        );
        filteredData = (data?.result?.recents ?? []).filter(
          (item) => item.country === catalogType,
        );
      }

      const skip = extra.skip ?? 0;
      if (skip > 0) {
        filteredData = filteredData.slice(skip);
      }
      if (filteredData.length === 0) return [];

      return await buildCatalogPage(
        filteredData.map((item) => ({
          provider: this.name,
          externalId: item.id,
          prefix: Prefix.ONETOUCHTV,
          title: item.title,
          type,
          sitePoster: fixOnetouchImage(item.image),
          year: safeParseYear(item.year, 0),
          country: item.country || name,
          tmdbIdOverride: this.getKnownTmdbId(item.id),
          saveToDb: true,
          includeBackground: true,
          fallback: true,
        })),
        config,
        defer,
      );
    } catch (error) {
      handleProviderError(
        error,
        this.logger,
        `Failed to get catalog ${args.id}`,
      );
      return [];
    }
  }

  async getMeta(
    content: ContentDetail,
    type: ContentType,
  ): Promise<MetaDetail | null> {
    try {
      const targetId = content.onetouchtvId || content.id;
      const knownId =
        this.getKnownTmdbId(targetId) ?? content.tmdbId?.toString();
      const [response, known] = await Promise.all([
        this.getDetail(targetId, type),
        knownId ? tmdb.getDetailTmdb(knownId, type) : null,
      ]);
      const detail = response.result;
      if (!detail) return null;

      let year = safeParseYear(detail.year);
      let releaseDate = `${year}-01-01T00:00:00.000Z`;

      const tmdbDetail = knownId
        ? known
        : await tmdb.searchDetail(
            detail.title,
            type,
            safeParseYear(detail.year, 0),
          );
      if (tmdbDetail) {
        year = tmdbDetail.year || year;
        releaseDate = `${year}-01-01T00:00:00.000Z`;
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
        logo: tmdbDetail?.logo ?? "",
        poster: image,
        background,
        description: tmdbDetail?.overview || detail.description,
        released: releaseDate,
        genres: detail.genres,
        videos,
      };

      if (ENV.DATABASE_ENABLED) {
        ProviderService.saveMetadata(
          {
            id: metaId,
            title: detail.title,
            ttl: null,
            provider: this.name,
            externalId: detail.id,
            image,
            year,
            type,
          },
          tmdbDetail,
        );
      }
      return meta;
    } catch (error) {
      handleProviderError(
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
    _config: UserConfig,
  ): Promise<Stream[]> {
    this.logger.log(`Stream | ${content.title} ${content.id}`);
    try {
      const { title, type, year, season, episode } = content;
      let onetouchtvId = content.onetouchtvId;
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

      ProviderService.enqueueSync(content, onetouchtvId, this.name, "content");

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
          const snapshot = await this.getFinalPlaylist(source.url, headers);
          const { url } = snapshot;
          let verifiedHls = false;
          if (snapshot.playlist !== null) {
            if (!isValidHlsPlaylist(snapshot.playlist)) return undefined;
            verifiedHls = true;
          } else if (snapshot.fetchedUrl) {
            return undefined;
          }
          const formatTitle = formatStreamTitle(
            detail.result.title,
            year,
            season,
            episode,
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
          return verifiedHls
            ? markStreamVerified(stream, { media: snapshot })
            : stream;
        }),
      );

      if (settled.some((result) => result.status === "rejected"))
        markIncomplete();
      const streams = settled.flatMap((result) =>
        result.status === "fulfilled" && result.value ? [result.value] : [],
      );

      return streams;
    } catch (error) {
      handleProviderError(
        error,
        this.logger,
        `Fail to get streams ${content.title}`,
      );
      return [];
    }
  }

  async getFinalPlaylist(
    url: string,
    headers?: Record<string, string>,
  ): Promise<Playlist & { url: string }> {
    const signature = headerKey(headers);
    let fetchedUrl = "";
    if (url.includes("m3u8")) {
      let playlistUrl = url;
      let playlist: string | null = null;
      let attempts = 0;
      const maxAttempts = 2;
      while (attempts < maxAttempts) {
        if (!isSafePublicUrl(playlistUrl)) break;
        fetchedUrl = playlistUrl;
        playlist = await axiosGet<string>(
          playlistUrl,
          {
            ...(headers ? { headers } : {}),
            timeout: CHECK_TIMEOUT_MS,
            responseType: "text",
            maxContentLength: 1024 * 1024,
            maxRedirects: 2,
            beforeRedirect: (options) =>
              assertSafeMediaRedirect(playlistUrl, headers, options["href"]),
          },
          0,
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
        playlistUrl = lastStreamUrl;
        attempts++;
      }
      if (playlist) {
        return { playlist, url: playlistUrl, fetchedUrl, headerKey: signature };
      }
    }
    return { playlist: null, url, fetchedUrl, headerKey: signature };
  }

  async getSubtitles(content: ContentDetail): Promise<Subtitle[]> {
    try {
      const { title, type, year, season, episode } = content;
      let onetouchtvId = content.onetouchtvId;
      if (onetouchtvId) {
        const savedSubtitles = await SubtitleService.getSubtitlesFromDb(
          `${this.name}:${onetouchtvId}`,
          1,
          content.episode ?? 1,
        );
        if (savedSubtitles.length > 0) {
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
      const episodeDetail = await this.getEpisode(
        episodeId,
        episodeParam,
        "track",
      );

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
        if (ENV.DATABASE_ENABLED) {
          const subtitleRows: SubtitleInsert[] = subtitles.map((sub) => ({
            ...sub,
            id: uuidv7(),
            season: "1",
            episode: episode?.toString() ?? "1",
            providerContentId: `${this.name}:${onetouchtvId}`,
            ttl: TTL_MS.stream,
          }));
          const providerId = onetouchtvId;
          ProviderService.enqueueSync(
            content,
            providerId,
            this.name,
            "subtitles",
            () =>
              SubtitleService.syncSubtitles(
                subtitleRows,
                this.name,
                providerId,
                episode,
              ),
          );
        }
      }
      return subtitles;
    } catch (error) {
      handleProviderError(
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
    const data = await axiosGet<OnetouchtvSearch>(
      url,
      undefined,
      isFilter ? 0 : 15 * 60_000,
    );
    if (!data) throw new OnetouchSearchError("Failed to get search results");
    if (isFilter && Array.isArray(data.result) && !data.result.length) {
      confirmedMiss();
      return { result: [] };
    }
    const result = data.result ?? [];
    if (!isFilter) return { result };
    try {
      const details = matchTitle(result, title, year, season);
      if (!details[0]) {
        confirmedMiss();
        return { result: [] };
      }
      return { result: details };
    } catch {
      confirmedMiss();
      return { result: [] };
    }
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

  async getEpisode(
    id: string,
    episode: string,
    field: "sources" | "track" = "sources",
  ): Promise<OnetouchtvEpisode> {
    const url = `${this.baseUrl}/vod/${encodeURIComponent(id)}/episode/${encodeURIComponent(episode)}`;
    const key = `onetouchtv:episode:${url}`;
    const cached = cache.getWithExpiry<OnetouchtvEpisode>(key);
    if (cached?.value.result[field]?.length) {
      limitValidity(cached.expiresAt);
      return cached.value;
    }
    const detailData = await axiosGet<OnetouchtvEpisode>(url, undefined, 0);
    if (!detailData?.result)
      throw new OnetouchEpisodeError("Failed to get episode detail");
    const sources = detailData.result.sources ?? [];
    const track = detailData.result.track ?? [];
    if (sources.length || track.length) {
      const expiresAt = Math.min(
        Date.now() + TTL_MS.stream,
        ...sources.map((source) => urlExpiry(source.url)),
        ...track.map((sub) => urlExpiry(sub.file)),
      );
      limitValidity(expiresAt);
      cache.set(key, detailData, expiresAt - Date.now());
    }
    return detailData;
  }
}
