import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  MetaVideo,
  Stream,
  Subtitle,
} from "@stremio-addon/sdk";
import axios from "axios";
import * as cheerio from "cheerio";
import https from "node:https";
import { Prefix, UserConfig } from "../lib/manifest.js";
import ProviderService from "../service/provider/provider-service.js";
import { axiosGet } from "../utils/axios.js";
import { cache, TTL_MS } from "../utils/cache.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { KISSBAE_ORIGIN, VIDBOLT_ORIGIN } from "../utils/constant.js";
import { handleError } from "../utils/error.js";
import { formatStreamTitle, safeParseYear } from "../utils/format.js";
import { matchTitle } from "../utils/fuse.js";
import { probeStreamInfo } from "../utils/info.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider } from "./provider.js";
import { tmdb } from "./tmdb.js";

export function slugTmdbId(slug: string): string | null {
  return /(-\d+)$/.exec(slug)?.[1]?.slice(1) ?? null;
}

export function parseBrowseItems(html: string): KissbaeItem[] {
  const items: KissbaeItem[] = [];
  const seen = new Set<string>();
  const $ = cheerio.load(html);

  $(".sw-item").each((_, el) => {
    const $item = $(el);
    const link = $item.find('a[href^="/movie/"]').first();
    const href = link.attr("href") ?? "";
    const slug = href.replace(/^\/movie\//, "").replace(/\/+$/, "");
    if (!slug || seen.has(slug)) return;

    const img = $item.find("img").first();
    const title =
      img.attr("alt")?.trim() ||
      link.attr("title")?.trim() ||
      link.text().trim() ||
      slug;
    const poster = img.attr("src") ?? img.attr("data-src") ?? "";

    seen.add(slug);
    items.push({ slug, title, poster });
  });

  return items;
}

export function parseWatchEpisodes(html: string, slug: string): number[] {
  const episodes = new Set<number>([1]);
  const epRegex = new RegExp(
    `href="/watch/${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\?ep=(\\d+)"`,
    "g",
  );
  for (const match of html.matchAll(epRegex)) {
    const ep = parseInt(match[1] ?? "0", 10);
    if (ep > 0) episodes.add(ep);
  }
  return [...episodes].sort((a, b) => a - b);
}

export function parseJsonLd(html: string): Record<string, unknown> | null {
  const match =
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (!match) return null;
  try {
    const data = JSON.parse(match[1] ?? "");
    const node = data?.["@graph"]?.[0] ?? data;
    return node && typeof node === "object" ? node : null;
  } catch {
    return null;
  }
}

export function tsdbUrl(
  tmdbId: string,
  type: ContentType,
  season?: number,
  episode?: number,
): string {
  const base = "https://api.thesubtitledb.org/v1/by-tmdb";
  if (type === "movie") return `${base}/movie/${tmdbId}?limit=100`;
  return `${base}/tv/${tmdbId}/season/${season ?? 1}/episode/${episode ?? 1}?limit=100`;
}

export function vidboltResolve(
  embedUrl: string,
): { embedPage: string; query: string } | null {
  const match = /\/embed\/(tv|movie)\/([^?]+)(\?[^"\\]*)?$/.exec(embedUrl);
  if (!match) return null;
  const kind = match[1];
  const parts = (match[2] ?? "").split("/");
  if (kind === "movie") {
    return {
      embedPage: `${VIDBOLT_ORIGIN}/embed/movie/${parts[0]}?autoPlay=true`,
      query: `type=movie&id=${parts[0]}&hevc=0`,
    };
  }
  const [id, season, episode] = parts;
  if (!id || !season || !episode) return null;
  return {
    embedPage: `${VIDBOLT_ORIGIN}/embed/tv/${id}/${season}/${episode}?autoPlay=true`,
    query: `type=tv&id=${id}&season=${season}&episode=${episode}&hevc=0`,
  };
}

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const vidboltClient = axios.create({
  timeout: 15000,
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 10 }),
});

export class KissbaeScraper extends BaseProvider {
  baseUrl = KISSBAE_ORIGIN;
  supportedPrefix: Prefix[] = [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.KISSKH,
    Prefix.KISSBAE,
    Prefix.ONETOUCHTV,
  ];

  async searchCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
  ): Promise<MetaPreview[]> {
    try {
      const search = args.extra.search;
      if (!search) return [];
      this.logger.log(`Search | ${search}`);
      const url = `${this.baseUrl}/api/search?q=${encodeURIComponent(search)}&limit=${PAGE_SIZE}`;
      const data = await axiosGet<KissbaeSearchResponse>(url);
      const results = (data?.results ?? []).filter((item) =>
        this.matchesType(item, args.type),
      );
      return await mapWithConcurrency(results, 5, (item) =>
        this.toMetaPreview(
          {
            slug: item.slug,
            title: item.title,
            poster: item.posterPath,
            year: item.year,
          },
          args.type,
          config,
          false,
        ),
      );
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
      const country = KISSBAE_CATALOG[name ?? ""];
      if (!country) return [];
      const siteType = type === "movie" ? "MOVIE" : "TV_SHOW";
      const page = this.getPage(PAGE_SIZE, extra.skip);
      const url = `${this.baseUrl}/browse?type=${siteType}&country=${country}&sort=updated&page=${page}`;
      this.logger.log(`GET catalog | ${url}`);
      const html = await axiosGet<string>(url);
      if (!html) return [];
      const items = parseBrowseItems(html);
      return await mapWithConcurrency(items, 5, (item) =>
        this.toMetaPreview(item, type, config, true),
      );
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
      const slug = content.kissbaeId;
      if (!slug) return null;
      const detail = await this.getDetail(slug, true);
      if (!detail) return null;
      const title = content.title || detail.title;
      const poster = content.thumbnail || detail.poster;
      const background = content.background || detail.backdrop;
      const year = safeParseYear(detail.year);
      const released = `${year}-01-01T00:00:00.000Z`;
      const episodes = detail.episodes ?? [1];
      const videos: MetaVideo[] = episodes.map((episode) => ({
        id: `${Prefix.KISSBAE}:${slug}:1:${episode}`,
        title: `${title} Episode ${episode}`,
        released,
        season: 1,
        episode,
        thumbnail: poster,
        background,
      }));
      const meta: MetaDetail = {
        id: `${Prefix.KISSBAE}:${slug}`,
        type,
        name: title,
        poster,
        background,
        description: content.overview || detail.description,
        genres: detail.genres,
      };
      if (type === "series" && videos.length > 0) meta.videos = videos;
      return meta;
    } catch (error) {
      handleError(error, this.logger, `Failed to get meta ${content.title}`);
      return null;
    }
  }

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    const { title, type, year, season, episode, altTitle } = content;
    try {
      const streamKey = `streams:${type}:${this.name}:${content.id}:${season}:${episode}:${config.info}`;
      const cached: Stream[] | null = cache.get(streamKey);
      if (cached) return cached;

      // Use known tmdbId directly without extra search roundtrip
      let tmdbId: string | null =
        (content.kissbaeId ? slugTmdbId(content.kissbaeId) : null) ??
        content.tmdbId?.toString() ??
        null;
      if (!tmdbId) {
        const found = await this.searchItem(title, type, year, season, altTitle);
        if (!found) return [];
        tmdbId = slugTmdbId(found.slug);
      }
      if (!tmdbId) return [];

      const siteSeason = type === "movie" ? undefined : (season ?? 1);
      const siteEpisode = type === "movie" ? undefined : (episode ?? 1);
      const embedUrl =
        type === "movie"
          ? `${VIDBOLT_ORIGIN}/embed/movie/${tmdbId}?autoPlay=true`
          : `${VIDBOLT_ORIGIN}/embed/tv/${tmdbId}/${siteSeason}/${siteEpisode}?autoPlay=true`;
      const resolved = await this.resolveVidbolt(embedUrl);
      if (!resolved?.sources?.length) return [];

      const settled = await Promise.allSettled(
        resolved.sources.map(async (source) => {
          const info = config.info
            ? await probeStreamInfo(source.url)
            : undefined;
          const formatTitle = formatStreamTitle(
            title,
            year,
            type === "movie" ? undefined : season,
            episode,
            info,
          );
          const stream: Stream = {
            url: source.url,
            name: this.displayName,
            description: [
              formatTitle,
              `${resolved.server} | ${source.quality ?? "auto"}${source.language ? ` | ${source.language}` : ""}`,
            ].join("\n"),
            behaviorHints: {
              notWebReady: true,
              bingeGroup: `${this.name}-${resolved.server}`,
              filename: `${formatTitle}-${this.name}`,
            },
          };
          return stream;
        }),
      );
      const streams = settled
        .filter((r): r is PromiseFulfilledResult<Stream> => r.status === "fulfilled")
        .map((r) => r.value);

      if (streams.length > 0) cache.set(streamKey, streams, TTL_MS.stream);
      return streams;
    } catch (error) {
      handleError(error, this.logger, `Failed to get streams ${title}`);
      return [];
    }
  }

  async getSubtitles(content: ContentDetail): Promise<Subtitle[]> {
    try {
      const tmdbId =
        (content.kissbaeId ? slugTmdbId(content.kissbaeId) : null) ??
        content.tmdbId?.toString();
      if (!tmdbId) return [];
      const cacheKey = `kissbae:subs:${tmdbId}:${content.type}:${content.season ?? 1}:${content.episode ?? 1}`;
      const cached: Subtitle[] | null = cache.get(cacheKey);
      if (cached) return cached;
      const data = await axiosGet<TsdbResponse>(
        tsdbUrl(tmdbId, content.type, content.season, content.episode),
      );
      const subs = this.tsdbSubtitles(data);
      if (subs.length > 0) cache.set(cacheKey, subs, TTL_MS.stream);
      return subs;
    } catch (error) {
      handleError(
        error,
        this.logger,
        `Failed to get subtitles ${content.title}`,
      );
      return [];
    }
  }

  tsdbSubtitles(data: TsdbResponse | null): Subtitle[] {
    return (data?.subtitles?.items ?? [])
      .filter((item) => item.download_url)
      .map((item) => {
        const sep = item.download_url.includes("?") ? "&" : "?";
        return {
          id: String(item.id),
          url: `${item.download_url}${sep}format=vtt`,
          lang: item.language,
          label: `${this.name}`,
        };
      });
  }

  async getDetail(
    slug: string,
    includeEpisodes = false,
  ): Promise<(KissbaeDetail & { episodes?: number[] }) | null> {
    const cacheKey = `kissbae:detail:${slug}:${includeEpisodes ? "ep" : "info"}`;
    const cached = cache.get(cacheKey) as
      | (KissbaeDetail & { episodes?: number[] })
      | null;
    if (cached) return cached;

    const encodedSlug = encodeURIComponent(slug);
    const [movieHtml, watchHtml] = includeEpisodes
      ? await Promise.all([
          axiosGet<string>(`${this.baseUrl}/movie/${encodedSlug}`),
          axiosGet<string>(`${this.baseUrl}/watch/${encodedSlug}`),
        ])
      : [
          await axiosGet<string>(`${this.baseUrl}/movie/${encodedSlug}`),
          null,
        ];
    if (!movieHtml) return null;

    const jsonLd = parseJsonLd(movieHtml) ?? {};
    const images = Array.isArray(jsonLd.image) ? jsonLd.image : [];
    const poster = this.imageUrl(
      typeof images[0] === "string" ? images[0] : "",
    );
    const backdrop = this.imageUrl(
      typeof images[1] === "string" ? images[1] : "",
    );
    const detail: KissbaeDetail & { episodes?: number[] } = {
      slug,
      title: (jsonLd.name as string) || slug,
      description: (jsonLd.description as string) || "",
      poster,
      backdrop,
      year: safeParseYear(jsonLd.datePublished as string | undefined),
      genres: Array.isArray(jsonLd.genre) ? jsonLd.genre.map(String) : [],
      ...(includeEpisodes
        ? { episodes: parseWatchEpisodes(watchHtml ?? "", slug) }
        : {}),
    };
    cache.set(cacheKey, detail, TTL_MS.content);
    return detail;
  }

  private async searchItem(
    title: string,
    type: ContentType,
    year?: number,
    season?: number,
    altTitle?: string,
  ): Promise<KissbaeItem | null> {
    const url = `${this.baseUrl}/api/search?q=${encodeURIComponent(title)}&limit=10`;
    const data = await axiosGet<KissbaeSearchResponse>(url);
    const results = (data?.results ?? []).filter((item) =>
      this.matchesType(item, type),
    );
    if (results.length === 0) return null;
    const candidates = results.map((item) => ({
      slug: item.slug,
      title: item.title,
      poster: item.posterPath,
      year: item.year ?? new Date().getUTCFullYear(),
    }));
    try {
      const [match] = matchTitle(candidates, title, year, season ?? 1, altTitle);
      return match ?? null;
    } catch {
      return null;
    }
  }

  private async resolveVidbolt(
    embedUrl: string,
  ): Promise<VidboltStream | null> {
    const target = vidboltResolve(embedUrl);
    if (!target) return null;
    const cacheKey = `kissbae:vidbolt:${target.query}`;
    const cached: VidboltStream | null = cache.get(cacheKey);
    if (cached) return cached;

    const page = await vidboltClient.get<string>(target.embedPage, {
      headers: BROWSER_HEADERS,
    });
    const token = /__vbTok="([^"]+)"/.exec(page.data ?? "")?.[1];
    if (!token) return null;
    const cookies = (page.headers["set-cookie"] ?? [])
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
    const response = await vidboltClient.get<VidboltResolveResponse>(
      `${VIDBOLT_ORIGIN}/api/resolve?${target.query}`,
      {
        headers: {
          ...BROWSER_HEADERS,
          Accept: "application/json, text/plain, */*",
          Origin: VIDBOLT_ORIGIN,
          Referer: target.embedPage,
          Cookie: cookies,
          "x-vb-token": token,
          "sec-fetch-dest": "empty",
          "sec-fetch-mode": "cors",
          "sec-fetch-site": "same-origin",
        },
      },
    );
    const stream = response.data?.stream;
    if (!stream) return null;
    cache.set(cacheKey, stream, TTL_MS.stream);
    return stream;
  }

  private async toMetaPreview(
    item: KissbaeItem,
    type: ContentType,
    config: UserConfig,
    saveToDb = true,
  ): Promise<MetaPreview> {
    const tmdbId = slugTmdbId(item.slug);
    const tmdbDetail = tmdbId ? await tmdb.getDetailTmdb(tmdbId, type) : null;
    return ProviderService.buildCatalogPreview(
      {
        provider: this.name,
        externalId: item.slug,
        prefix: Prefix.KISSBAE,
        title: item.title,
        type,
        sitePoster: this.imageUrl(item.poster),
        ...(item.year !== undefined ? { year: item.year } : {}),
        tmdbDetail,
        saveToDb,
      },
      config,
    );
  }

  private matchesType(item: KissbaeSearchResult, type: ContentType) {
    if (type === "movie") return item.type === "MOVIE";
    return item.type === "TV_SHOW" || item.type === "REALITY_SHOW";
  }
}

export interface KissbaeItem {
  slug: string;
  title: string;
  poster: string;
  year?: number;
}

interface KissbaeSearchResult {
  slug: string;
  title: string;
  originalTitle?: string;
  posterPath: string;
  year: number;
  type: string;
  status?: string;
  score?: string;
}

interface KissbaeSearchResponse {
  results: KissbaeSearchResult[];
}

interface KissbaeDetail {
  slug: string;
  title: string;
  description: string;
  poster: string;
  backdrop: string;
  year: number;
  genres: string[];
}

interface VidboltSource {
  url: string;
  kind?: string;
  quality?: string;
  language?: string;
}

interface VidboltStream {
  server: string;
  sources: VidboltSource[];
}

interface VidboltResolveResponse {
  stream: VidboltStream | null;
}

interface TsdbItem {
  id: number;
  language: string;
  format: string;
  download_url: string;
}

interface TsdbResponse {
  subtitles?: {
    items?: TsdbItem[];
  };
}

const PAGE_SIZE = 24;
const KISSBAE_CATALOG: Record<string, string> = {
  Korean: "KR",
  Chinese: "CN",
  Japanese: "JP",
  HongKong: "HK",
  Taiwanese: "TW",
  Thai: "TH",
  US: "US",
};
