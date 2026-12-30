import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  MetaVideo,
  Stream,
} from "@stremio-addon/sdk";
import * as cheerio from "cheerio";
import { Prefix, UserConfig } from "../lib/manifest.js";
import { axiosGet } from "../utils/axios.js";
import { cache, TTL_MS } from "../utils/cache.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { IDRAMA_ORIGIN } from "../utils/constant.js";
import { handleError } from "../utils/error.js";
import { formatStreamTitle, safeParseYear } from "../utils/format.js";
import { probeStreamInfo } from "../utils/info.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider } from "./provider.js";

interface IDramaItem {
  id: string;
  title: string;
  url: string;
  poster: string;
  type: ContentType;
}
interface IDramaDetail {
  urls: string[];
  title: string;
  description: string;
  thumbnail: string;
  year: number;
}
interface IDramaBloggerResult {
  entry?: {
    content?: { $t: string };
    title?: { $t: string };
    published?: { $t: string };
    media$thumbnail?: { url: string };
  };
}

const PLAYER_POST_ID_RE =
  /id=["']player["'][^>]*data-post-id=["']([^"']+)["']|data-post-id=["']([^"']+)["'][^>]*id=["']player["']/i;

export class IDramaScraper extends BaseProvider {
  baseUrl = IDRAMA_ORIGIN;
  supportedPrefix: Prefix[] = [Prefix.IDRAMA];
  pageSize = 30;
  public readonly BLOG_IDS = {
    TVSABAY: "8016412028548971199",
    ONELEGEND: "596013908374331296",
  };

  async searchCatalog(
    args: CatalogHandlerArgs,
    _config: UserConfig,
  ): Promise<MetaPreview[]> {
    try {
      const { type, extra } = args;
      const search = extra.search;
      if (!search) return [];
      this.logger.log(`Search | ${search}`);
      const url = `${this.baseUrl}/?s=${encodeURIComponent(search)}`;
      const searchKey = `search:${url}`;
      const cacheCatalog: MetaPreview[] | null = cache.get(searchKey);
      if (cacheCatalog) return cacheCatalog;

      const items = await this.getItems(url);
      const catalog: MetaPreview[] = items.map((item) => ({
        id: item.id,
        type,
        name: item.title,
        poster: item.poster,
      }));
      if (catalog.length > 0) {
        cache.set(searchKey, catalog);
      }
      return catalog;
    } catch (error) {
      handleError(error, this.logger, `searchCatalog (${args.extra.search})`);
      return [];
    }
  }

  async getCatalog(
    args: CatalogHandlerArgs,
    _config: UserConfig,
  ): Promise<MetaPreview[]> {
    try {
      const { type, extra } = args;
      const page = this.getPage(this.pageSize, extra.skip);
      const url = `${this.baseUrl}/page/${page}/`;
      const catalogKey = `catalog:${url}`;
      const cacheCatalog: MetaPreview[] | null = cache.get(catalogKey);
      if (cacheCatalog) return cacheCatalog;

      const items = await this.getItems(url);
      const catalog: MetaPreview[] = items.map((item) => ({
        id: item.id,
        type,
        name: item.title,
        poster: item.poster,
      }));
      if (catalog.length > 0) {
        cache.set(catalogKey, catalog, 4 * 60 * 60 * 1000);
      }
      return catalog;
    } catch (error) {
      handleError(error, this.logger, `getCatalog (${args.id})`);
      return [];
    }
  }

  async _scrapeDetail(url: string) {
    const cacheKey = `idrama:scrape:${url}`;
    const cached = cache.get(cacheKey) as {
      title: string;
      description: string;
      thumbnail: string;
      postId: string;
    } | null;
    if (cached) return cached;

    this.logger.log(`GET scrape | ${url}`);
    const response = await axiosGet<string>(url);
    if (!response) return null;
    const $ = cheerio.load(response);
    const rawTitle =
      $("h1.entry-title").text().trim() || $("title").text().trim();
    const title = rawTitle.replace(/-\[.*/g, "");
    const description = $("#player").next("p").text().trim();
    const thumbnail = $('meta[property="og:image"]').attr("content") || "";
    const postId = $("div#player").attr("data-post-id") || "";
    const result = { title, description, thumbnail, postId };
    cache.set(cacheKey, result, TTL_MS.content);
    return result;
  }

  private async _scrapePostId(url: string): Promise<string> {
    const cached = cache.get(`idrama:postid:${url}`) as string | null;
    if (cached) return cached;

    const html = await axiosGet<string>(url);
    if (!html) return "";
    const match = PLAYER_POST_ID_RE.exec(html);
    const postId = match?.[1] || match?.[2] || "";
    if (postId) {
      cache.set(`idrama:postid:${url}`, postId, TTL_MS.content);
      return postId;
    }
    const $ = cheerio.load(html);
    const domPostId = $("div#player").attr("data-post-id") || "";
    if (domPostId) {
      cache.set(`idrama:postid:${url}`, domPostId, TTL_MS.content);
    }
    return domPostId;
  }

  async getMeta(
    content: ContentDetail,
    _type: ContentType,
  ): Promise<MetaDetail | null> {
    try {
      const id = content.idramaId;
      if (!id) return null;
      const metaKey = `meta:${this.name}:${id}`;
      const cacheMeta: MetaDetail | null = cache.get(metaKey);
      if (cacheMeta) return cacheMeta;

      const videos = await this._getEpisodes(id);
      const title = videos[0]?.title || content.title || "";
      const released = videos[0]?.released || new Date().toISOString();
      const slug = title
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const detail = slug
        ? await this._scrapeDetail(`${this.baseUrl}/${slug}`)
        : null;
      const thumbnail = detail?.thumbnail || videos[0]?.thumbnail || "";
      videos.forEach((video) => {
        if (thumbnail) video.thumbnail = thumbnail;
      });
      const name = title || detail?.title || "";
      const meta: MetaDetail = {
        id: `idrama:${id}`,
        name,
        type: "series",
        description: detail?.description || name,
        poster: thumbnail,
        background: thumbnail,
        videos,
        released,
      };
      cache.set(metaKey, meta);
      return meta;
    } catch (error) {
      handleError(error, this.logger, `getMeta (${content.idramaId})`);
      return null;
    }
  }

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    const { title, type, year, season, episode } = content;
    const postId = content.idramaId || content.id;
    try {
      if (!postId) return [];
      this.logger.log(`Stream | ${title} ${postId}`);
      const streamKey = `streams:${type}:${this.name}:${postId}:${season}:${episode}:${config.info}`;
      const cacheStreams: Stream[] | null = cache.get(streamKey);
      if (cacheStreams) return cacheStreams;

      const detail = await this.getStreamDetail(postId);
      if (!detail) return [];
      const url = episode ? detail.urls[episode - 1] : detail.urls[0];
      if (!url) return [];

      const info = config.info ? await probeStreamInfo(url) : undefined;
      const formatTitle = formatStreamTitle(title, year, season, episode, info);
      this.logger.log(`Stream Url | ${url}`);
      const streams: Stream[] = [
        {
          url,
          name: this.displayName,
          description: formatTitle,
          behaviorHints: {
            notWebReady: true,
            bingeGroup: this.displayName,
            filename: `${formatTitle}-${this.name}`,
          },
        },
      ];
      cache.set(streamKey, streams, TTL_MS.stream);
      return streams;
    } catch (error) {
      handleError(error, this.logger, `getStreams (${postId})`);
      return [];
    }
  }

  async _getEpisodes(postId: string): Promise<MetaVideo[]> {
    try {
      const detail = await this.getStreamDetail(postId);
      if (!detail) return [];
      const { urls, title, thumbnail } = detail;
      return urls.map((url, index) => {
        const season = 1;
        const rawDate = this._extractReleasedDate(url);
        const parsed = new Date(rawDate);
        const released = Number.isNaN(parsed.getTime())
          ? new Date().toISOString()
          : parsed.toISOString();
        return {
          id: `idrama:${postId}:${season}:${index + 1}`,
          title,
          overview: title,
          released,
          episode: index + 1,
          season,
          thumbnail,
        };
      });
    } catch (error) {
      handleError(error, this.logger, `Episodes not found (${postId})`);
      return [];
    }
  }

  async getStreamDetail(postId: string): Promise<IDramaDetail | null> {
    const detailKey = `detail:idrama:${postId}`;
    const cacheDetail = cache.get(detailKey);
    if (cacheDetail) return cacheDetail;

    const isOneLegend =
      this.baseUrl.toLowerCase().includes("onelegend") ||
      this.baseUrl.toLowerCase().includes("idramahd");
    const blogId = isOneLegend
      ? this.BLOG_IDS.ONELEGEND
      : this.BLOG_IDS.TVSABAY;
    const feedUrl = `https://www.blogger.com/feeds/${blogId}/posts/default/${encodeURIComponent(postId)}?alt=json`;
    this.logger.log(`GET blogger | ${feedUrl}`);
    const data = await axiosGet<IDramaBloggerResult>(feedUrl);
    const entry = data?.entry;
    if (!entry) return null;

    const rawTitle = entry.title?.$t || "";
    const title =
      rawTitle.match(/^[A-Za-z0-9 ]*/)?.[0].trim() ||
      rawTitle.replace(/[^A-Za-z0-9 ]/g, "").trim();
    const urls = this._extractVideoLinks(entry.content?.$t || "");
    const thumbnail = entry.media$thumbnail?.url || "";
    const year = safeParseYear(entry.published?.$t);
    const detail: IDramaDetail = {
      urls,
      title,
      description: title,
      thumbnail,
      year,
    };
    cache.set(detailKey, detail, 1 * 60 * 60 * 1000);
    return detail;
  }

  _extractReleasedDate = (url: string): string => {
    const match = url.match(/\/(\d{4})\/(\d{2})(\d{2})\//);
    return match
      ? `${match[1]}-${match[2]}-${match[3]}`
      : new Date().toISOString();
  };

  _extractVideoLinks = (text: string): string[] => {
    const regex = /https?:\/\/[^\s"';<> ]+\.(?:m3u8|mp4)(?:\?[^\s"';<> ]+)?/gi;
    const matches = text.match(regex);
    this.logger.log(`Extracted Urls | ${JSON.stringify(matches?.length)}`);
    return matches ? Array.from(new Set(matches)) : [];
  };

  /**
   * Scrapes the list grid (article.hitmag-post)
   */
  async getItems(url: string): Promise<IDramaItem[]> {
    this.logger.log(`GET items | ${url}`);
    const data = await axiosGet<string>(url, { headers: this.headers });
    if (!data) return [];
    const $ = cheerio.load(data);

    const parsedItems = $("article.hitmag-post")
      .toArray()
      .map((el) => {
        const $el = $(el);
        const a = $el.find("h3.entry-title a");
        const img = $el.find(".archive-thumb img");

        const rawTitle = a.text().trim();
        const title = rawTitle.replace(/-\[.*/g, "");
        const link = a.attr("href") || "";
        let poster = img.attr("data-src") || img.attr("src") || "";
        if (!poster && img.attr("srcset")) {
          poster = img.attr("srcset")!.split(",")[0]?.split(" ")[0] || "";
        }
        return { title, link, poster };
      })
      .filter((item) => item.title && item.link);

    const results = await mapWithConcurrency(
      parsedItems,
      5,
      async (item): Promise<IDramaItem | null> => {
        try {
          const postId = await this._scrapePostId(item.link);
          if (!postId) return null;
          return {
            id: `idrama:${postId}`,
            title: item.title,
            url: item.link,
            poster: item.poster,
            type: item.link.includes("/tvshows/") ? "series" : "movie",
          };
        } catch (err) {
          handleError(
            err,
            this.logger,
            `Failed to get meta for ${item.title}`,
          );
          return null;
        }
      },
    );

    return results.filter((item): item is IDramaItem => item !== null);
  }
}
