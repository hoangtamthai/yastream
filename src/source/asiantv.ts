import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  MetaVideo,
  Stream,
} from "@stremio-addon/sdk";
import { Prefix, UserConfig } from "../lib/manifest.js";
import { axiosGet } from "../utils/axios.js";
import { speculative } from "../service/background/queue.js";
import { providerAvailable } from "../service/resource/provider-results.js";
import { urlExpiry } from "../utils/url-validation.js";
import { createSingleflight } from "../utils/concurrency.js";
import { ENV } from "../utils/env.js";
import {
  confirmedMiss,
  currentOperation,
  limitValidity,
  markIncomplete,
  operationSignal,
} from "../utils/operation.js";
import { cache, cacheEvent, TTL_MS } from "../utils/cache.js";
import { buildCatalogPage, CatalogInput } from "../service/provider/catalog.js";
import { ASIANTV_ORIGIN } from "../utils/constant.js";
import { handleProviderError } from "../utils/error.js";
import { formatStreamTitle, safeParseYear } from "../utils/format.js";
import { matchTitle } from "../utils/fuse.js";
import { optionalStreamInfo } from "../utils/info.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider, DeferCatalog } from "./provider.js";

export function sortEpisodes(episodes: AsiantvEpisode[]): AsiantvEpisode[] {
  if (episodes.length === 0) return [];
  const names = episodes.map((episode) => episode.name);
  const isNumeric = names.every((name) => /^\d+(\.\d+)?$/.test(name));
  if (isNumeric) {
    return [...episodes].sort(
      (a, b) => parseFloat(a.name) - parseFloat(b.name),
    );
  }
  const isDate = names.every((name) => /^\d{4}-\d{2}-\d{2}$/.test(name));
  if (isDate) {
    return [...episodes].sort((a, b) => a.name.localeCompare(b.name));
  }
  return [...episodes].reverse();
}

export function isPlayableMirror(mirror: AsiantvMirror) {
  return Boolean(
    mirror.videourl &&
    (mirror.videotype === 2 || mirror.videourl.includes(".m3u8")),
  );
}

function stripLanguageTag(title: string) {
  return title.replace(/\s*\((?:Cantonese|Mandarin|粵|國)[^)]*\)\s*$/i, "");
}

function isValidYear(year: number) {
  return Number.isInteger(year) && year >= 1900 && year <= 2100;
}

function episodeReleased(name: string, year: number) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(name)) {
    const parsed = new Date(name);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  const releaseYear = safeParseYear(year);
  return `${releaseYear}-01-01T00:00:00.000Z`;
}

const episodeOnce = createSingleflight();

export class AsiantvScraper extends BaseProvider {
  baseUrl = ASIANTV_ORIGIN;
  supportedPrefix: Prefix[] = [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.ASIANTV,
  ];

  async searchCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
    defer?: DeferCatalog,
  ): Promise<MetaPreview[]> {
    try {
      const { type, extra } = args;
      const search = extra.search;
      if (!search) return [];
      this.logger.log(`Search | ${search}`);
      const siteType = type === "movie" ? 2 : 1;
      const url = `${this.baseUrl}/api/movies?search=${encodeURIComponent(search)}&type=${siteType}&limit=${PAGE_SIZE}`;
      const data = await axiosGet<AsiantvList>(url);
      if (!data?.movies?.length) return [];
      const movies = data.movies.filter((movie) =>
        this.matchesType(movie, type),
      );
      return await buildCatalogPage(
        movies.map((movie) => this.toInput(movie, type, false)),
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
      const country = ASIANTV_CATALOG[name ?? ""];
      if (!country) return [];
      const siteType = type === "movie" ? 2 : 1;
      const page = this.getPage(PAGE_SIZE, extra.skip);
      const url = `${this.baseUrl}/api/movies?type=${siteType}&country=${country}&limit=${PAGE_SIZE}&page=${page}`;
      this.logger.log(`GET catalog | ${url}`);
      const data = await axiosGet<AsiantvList>(url);
      if (!data?.movies?.length) return [];
      const movies = data.movies.filter((movie) =>
        this.matchesType(movie, type),
      );
      return await buildCatalogPage(
        movies.map((movie) => this.toInput(movie, type, true, name)),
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
      const asiantvId = content.asiantvId;
      if (!asiantvId) return null;
      const detail = await this.getDetail(asiantvId);
      if (!detail) return null;
      const episodes = sortEpisodes(detail.episodes ?? []);
      const poster = content.thumbnail || this.imageUrl(detail.poster);
      const background = content.background || this.imageUrl(detail.backdrop);
      const year = isValidYear(content.year)
        ? content.year
        : safeParseYear(detail.year);
      const title = content.title || detail.title;
      const videos: MetaVideo[] = episodes.map((episode, index) => ({
        id: `${Prefix.ASIANTV}:${asiantvId}:1:${index + 1}`,
        title: episode.name === "Full" ? title : `${title} ${episode.name}`,
        released: episodeReleased(episode.name, year),
        season: 1,
        episode: index + 1,
        thumbnail: poster,
        background,
      }));
      const meta: MetaDetail = {
        id: `${Prefix.ASIANTV}:${asiantvId}`,
        type,
        name: title,
        poster,
        background,
        description: content.overview || detail.description,
        released: episodeReleased(episodes[0]?.name ?? "", year),
        genres: detail.categories,
      };
      if (type === "series" && videos.length > 0) meta.videos = videos;
      return meta;
    } catch (error) {
      handleProviderError(
        error,
        this.logger,
        `Failed to get meta ${content.title}`,
      );
      return null;
    }
  }

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    const { title, type, year, season, episode, altTitle } = content;
    try {
      let asiantvId = content.asiantvId;
      if (!asiantvId) {
        const found = await this.searchMovie(
          title,
          type,
          year,
          season,
          altTitle,
        );
        if (!found) return [];
        asiantvId = found.id;
      }
      const detail = await this.getDetail(asiantvId);
      if (!detail) return [];

      const episodes = sortEpisodes(detail.episodes ?? []);
      const epNum = episode ?? 1;
      const allNumeric = episodes.every((ep) => /^\d+(\.\d+)?$/.test(ep.name));
      const target =
        type === "movie"
          ? episodes[0]
          : allNumeric
            ? episodes.find((ep) => parseFloat(ep.name) === epNum)
            : (episodes.find((ep) => parseFloat(ep.name) === epNum) ??
              episodes[epNum - 1]);
      if (!target) return [];

      const episodeDetail = await this.getEpisode(target.id);
      if (!episodeDetail?.servers?.length) return [];

      const responses = await Promise.allSettled(
        episodeDetail.servers.map(async (server) => ({
          server,
          mirrors: (await this.getMirrors(server.eId)).filter(isPlayableMirror),
        })),
      );

      const mirrorsByServer = responses.flatMap((result) => {
        if (result.status === "fulfilled") return [result.value];
        markIncomplete();
        return [];
      });

      // Keep distinct signed and language-specific variants.
      const seenKeys = new Set<string>();
      const uniqueMirrors: Array<{
        server: AsiantvServer;
        mirror: AsiantvMirror;
        index: number;
      }> = [];
      for (const { server, mirrors } of mirrorsByServer) {
        mirrors.forEach((mirror, index) => {
          if (!mirror.videourl) return;
          const key = JSON.stringify([server.langName, mirror.videourl]);
          if (seenKeys.has(key)) return;
          seenKeys.add(key);
          uniqueMirrors.push({ server, mirror, index });
        });
      }

      const settled = await Promise.allSettled(
        uniqueMirrors.map(async ({ server, mirror, index }) => {
          const info = config.info
            ? optionalStreamInfo(mirror.videourl)
            : undefined;
          const formatTitle = formatStreamTitle(
            title,
            year,
            type === "movie" ? undefined : season,
            episode,
            info,
          );
          const stream: Stream = {
            url: mirror.videourl,
            name: this.displayName,
            description: `${formatTitle}\n${server.langName} | ${mirror.name}`,
            behaviorHints: {
              notWebReady: true,
              bingeGroup: `${this.name}-${server.langName}-${index}`,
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

      if (
        streams.length &&
        ENV.PREFETCH_NEXT_EPISODE &&
        type === "series" &&
        allNumeric &&
        Number.isInteger(epNum) &&
        epNum > 0 &&
        !currentOperation()?.failure &&
        !currentOperation()?.background &&
        !currentOperation()?.signal?.aborted
      ) {
        const next = episodes.find((ep) => Number(ep.name) === epNum + 1);
        if (next) this.prefetchEpisode(next.id);
      }
      return streams;
    } catch (error) {
      handleProviderError(error, this.logger, `Failed to get streams ${title}`);
      return [];
    }
  }

  async getDetail(id: string): Promise<AsiantvMovie | null> {
    const cacheKey = `asiantv:detail:${id}`;
    const cached: AsiantvMovie | null = cache.get(cacheKey);
    if (cached) return cached;
    const url = `${this.baseUrl}/api/movies/${encodeURIComponent(id)}`;
    this.logger.log(`GET detail | ${url}`);
    const data = await axiosGet<AsiantvDetail>(url);
    if (!data?.movie) return null;
    cache.set(cacheKey, data.movie, TTL_MS.content);
    return data.movie;
  }

  // AsianTV exposes episode server identifiers separately from ephemeral media
  // URLs. Only this metadata is safe to fetch speculatively.
  private prefetchEpisode(id: number) {
    const key = `asiantv:episode:${id}`;
    if (
      speculative.busy ||
      !providerAvailable(this.name, "stream") ||
      cache.get(key)
    )
      return;
    speculative.enqueue("prefetch", key, async () => {
      if (cache.get(key)) return;
      cacheEvent("prefetch", "requested");
      const data = await this.getEpisode(id);
      if (data) cache.set(`prefetch:${key}`, true, TTL_MS.stream);
    });
  }

  private async getEpisode(id: number): Promise<AsiantvEpisodeDetail | null> {
    const key = `asiantv:episode:${id}`;
    const cached = cache.get<AsiantvEpisodeDetail>(key);
    if (cached) {
      if (
        ENV.PREFETCH_NEXT_EPISODE &&
        !currentOperation()?.background &&
        cache.get(`prefetch:${key}`)
      ) {
        cacheEvent("prefetch", "used");
        cache.delete(`prefetch:${key}`);
      }
      return cached;
    }
    const load = async () => {
      const url = `${this.baseUrl}/api/episodes/${id}`;
      const data = await axiosGet<AsiantvEpisodeResponse>(
        url,
        currentOperation()?.background
          ? { timeout: 2000, signal: AbortSignal.timeout(2000) }
          : undefined,
      );
      if (!data?.episode) return null;
      cache.set(key, data.episode, TTL_MS.stream);
      return data.episode;
    };
    return operationSignal() ? load() : episodeOnce(key, load);
  }

  private async getMirrors(eId: number): Promise<AsiantvMirror[]> {
    const cacheKey = `asiantv:mirrors:${eId}`;
    const cached = cache.getWithExpiry<AsiantvMirror[]>(cacheKey);
    if (cached) {
      limitValidity(cached.expiresAt);
      return cached.value;
    }
    const url = `${this.baseUrl}/api/ep/${eId}`;
    this.logger.log(`GET mirrors | ${url}`);
    const data = await axiosGet<AsiantvMirror[]>(url);
    if (!Array.isArray(data)) return [];
    const expires = Math.min(
      Date.now() + TTL_MS.stream,
      ...data.map((mirror) => urlExpiry(mirror.videourl)),
    );
    if (data.length) cache.set(cacheKey, data, expires - Date.now());
    limitValidity(expires);
    return data;
  }

  private async searchMovie(
    title: string,
    type: ContentType,
    year?: number,
    season?: number,
    altTitle?: string,
  ): Promise<AsiantvMovie | null> {
    const cacheKey = `asiantv:search:${type}:${title}:${year ?? ""}:${season ?? ""}`;
    const cached = cache.get(cacheKey) as AsiantvMovie | null;
    if (cached) return cached;

    const siteType = type === "movie" ? 2 : 1;
    const url = `${this.baseUrl}/api/movies?search=${encodeURIComponent(title)}&type=${siteType}&limit=10`;
    const data = await axiosGet<AsiantvList>(url);
    if (!data?.movies?.length) {
      if (Array.isArray(data?.movies)) confirmedMiss();
      return null;
    }
    const candidates = data.movies
      .filter((movie) => this.matchesType(movie, type))
      .map((movie) => ({ ...movie, title: movie.englishTitle || movie.title }));
    if (candidates.length === 0) return null;
    try {
      const [match] = matchTitle(
        candidates,
        title,
        year,
        season ?? 1,
        altTitle,
      );
      if (match) {
        cache.set(cacheKey, match, TTL_MS.provider);
      }
      return match ?? null;
    } catch {
      return null;
    }
  }

  private toInput(
    movie: AsiantvMovie,
    type: ContentType,
    saveToDb: boolean,
    country?: string,
  ): CatalogInput {
    const title = movie.englishTitle || movie.title;
    return {
      provider: this.name,
      externalId: movie.id,
      prefix: Prefix.ASIANTV,
      title,
      type,
      sitePoster: this.imageUrl(movie.poster),
      ...(isValidYear(movie.year) ? { year: movie.year } : {}),
      searchTitle: stripLanguageTag(title),
      country,
      saveToDb,
    };
  }

  private matchesType(movie: AsiantvMovie, type: ContentType) {
    if (type === "movie") return movie.type === "single";
    return movie.type === "series" || movie.type === "show";
  }
}

export interface AsiantvEpisode {
  id: number;
  name: string;
}

export interface AsiantvMovie {
  id: string;
  title: string;
  englishTitle: string;
  poster: string;
  backdrop: string;
  year: number;
  categories: string[];
  description: string;
  type: string;
  episodes?: AsiantvEpisode[];
}
export interface AsiantvMirror {
  name: string;
  videourl: string;
  videotype: number;
}
interface AsiantvList {
  movies: AsiantvMovie[];
}
interface AsiantvDetail {
  movie: AsiantvMovie;
}
interface AsiantvServer {
  langName: string;
  eId: number;
}
interface AsiantvEpisodeDetail {
  id: number;
  servers: AsiantvServer[];
}
interface AsiantvEpisodeResponse {
  episode: AsiantvEpisodeDetail;
}

const PAGE_SIZE = 20;
const ASIANTV_CATALOG: Record<string, number> = {
  Korean: 2,
  Chinese: 3,
  US: 6,
  Japanese: 4,
  Cantonese: 1,
  Taiwanese: 5,
};
