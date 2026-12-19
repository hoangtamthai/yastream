import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  MetaVideo,
  Stream,
} from "@stremio-addon/sdk";
import * as cheerio from "cheerio";
import { uuidv7 } from "uuidv7";
import { upsertStream } from "../db/queries.js";
import {
  getMkvdrama,
  upsertMkvdrama as upsertMkvdramas,
} from "../db/query/mkvdrama.js";
import { upsertOuos } from "../db/query/ouo.js";
import { EJob, JOB_STATUS, JOB_TYPE } from "../db/schema/job.js";
import { EOuoInsert } from "../db/schema/ouo.js";
import { Prefix, UserConfig } from "../lib/manifest.js";
import {
  addJob,
  addJobs,
  getJob,
  getJobQueue,
  JobMkvdramaScrape,
  JobMkvdramaStream,
  MkvdramaJobRunner,
} from "../service/job/job.js";
import ProviderService from "../service/provider/provider-service.js";
import StreamService from "../service/resource/stream-service.js";
import { axiosGet } from "../utils/axios.js";
import {
  FlareSolverrResponse,
  getFlareSolverr,
} from "../utils/browser/flaresolverr.js";
import { getRedirectedUrlCDP } from "../utils/browser/puppeteer.js";
import { cache, TTL_MS } from "../utils/cache.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import {
  FILECRYPT_HOST,
  MKVDRAMA_HOST,
  MKVDRAMA_ORIGIN,
  VIEWCRATE_HOST,
} from "../utils/constant.js";
import { hashMD5 } from "../utils/crypto.js";
import { getOrigin } from "../utils/domain.js";
import { handleError, MkvdramaError, OuoError } from "../utils/error.js";
import { Quality } from "../utils/info.js";
import { ntfy } from "../utils/notify/ntfy.js";
import { matchesAnyHost, matchesHost } from "../utils/url-validation.js";
import { EpisodeHoster, hosterToStream } from "./hoster/hoster.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider } from "./provider.js";
import { getUrlsFromFilecrypt } from "./web/filecrypt.js";
import { getUrlsFromMkvdrama } from "./web/mkvdrama.js";
import { getOuoFinalUrl, getOuoId, OUO_HOSTS } from "./web/ouo.js";
import { getUrlsFromViewcrateDlc } from "./web/viewcrate.js";

interface MkvdramaSeries {
  id: string;
  title: string;
  url: string;
  poster: string;
  type: ContentType;
  country: string;
}

const BEST_QUALITIES = ["2160p", "1080pHD", "1080p"];

const MKVDRAMA_COUNTRY: Record<string, string> = {
  Korean: "south-korea",
  Chinese: "china",
  Japanese: "japan",
  Thai: "thailand",
  Philippine: "philippines",
  Popular: "",
};

function safeIsoString(dateStr?: string): string {
  const parsed = dateStr ? new Date(dateStr) : new Date();
  return Number.isNaN(parsed.getTime())
    ? new Date().toISOString()
    : parsed.toISOString();
}

export class MkvdramaScraper extends BaseProvider implements MkvdramaJobRunner {
  readonly baseUrl = MKVDRAMA_ORIGIN;
  readonly supportedPrefix: Prefix[] = [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.KISSKH,
    Prefix.ONETOUCHTV,
    Prefix.MKVDRAMA,
  ];
  readonly pageSize = 30;

  async searchCatalog(
    args: CatalogHandlerArgs,
    _config: UserConfig,
  ): Promise<MetaPreview[]> {
    const { type, extra } = args;
    const search = extra.search;
    if (!search) return [];
    this.logger.log(`Search | ${search}`);
    const url = `${this.baseUrl}/search?q=${encodeURIComponent(search)}`;
    const cacheKey = `search:${this.name}:${url}`;
    const cacheResult: MetaPreview[] | null = cache.get(cacheKey);
    if (cacheResult) return cacheResult;
    const items = await this.getItems(url);
    const catalog: MetaPreview[] = items.map((item) => ({
      id: `${this.name}:${item.id}`,
      type: type || "series",
      name: item.title,
      poster: item.poster,
    }));
    if (catalog.length > 0) {
      cache.set(cacheKey, catalog, 30 * 60 * 1000);
    }
    return catalog;
  }

  async getCatalog(
    args: CatalogHandlerArgs,
    _config: UserConfig,
  ): Promise<MetaPreview[]> {
    const { id, type, extra } = args;
    const skip = extra.skip;
    const cacheKey = `catalog:${this.name}:${id}:${skip ?? 0}`;
    const cacheResult: MetaPreview[] | null = cache.get(cacheKey);
    if (cacheResult) return cacheResult;

    const [, , country] = id.split(".");
    const page = this.getPage(this.pageSize, skip);
    const countryName = MKVDRAMA_COUNTRY[country ?? ""] ?? "";
    const url = `${this.baseUrl}/titles?country[]=${countryName}&status=&type=drama&order=latest&page=${page}`;
    const items = await this.getItems(url);
    const catalog: MetaPreview[] = items.map((item) => ({
      id: `mkvdrama:${item.id}`,
      type: type || "series",
      name: item.title,
      poster: item.poster,
    }));
    if (catalog.length > 0) {
      cache.set(cacheKey, catalog, 60 * 60 * 1000);
    }
    return catalog;
  }

  async getMeta(
    content: ContentDetail,
    _type: ContentType,
  ): Promise<MetaDetail | null> {
    const { mkvdramaId } = content;
    if (!mkvdramaId) return null;
    const metaKey = `meta:${this.name}:${mkvdramaId}`;
    const cacheMeta: MetaDetail | null = cache.get(metaKey);
    if (cacheMeta) return cacheMeta;
    const data = await this.getDetailAndEpisodes(mkvdramaId);
    if (!data?.detail) return null;
    const meta: MetaDetail = {
      ...data.detail,
      type: "series",
      videos: data.episodes,
    };
    cache.set(metaKey, meta, 60 * 60 * 1000);
    return meta;
  }

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    try {
      const { title, type, id, season } = content;
      this.logger.log(`Stream | ${title} ${id}`);
      const mkvdramaId = content.mkvdramaId;
      if (!mkvdramaId) return [];

      const episode = content.episode ?? 1;
      const configHash = hashMD5(
        `${config.tbKey}:${config.mfpUrl}:${config.mfpPass}:${config.ip}`,
      );
      const streamKey = `streams:${type}:${configHash}:${this.name}:${id}:${season}:${episode}`;
      const cacheStreams: Stream[] | null = cache.get(streamKey);
      if (cacheStreams) return cacheStreams;

      const dbStreams = await StreamService.getDbStreams(
        `${this.name}:${mkvdramaId}`,
        1,
        episode,
        this.displayName,
        config,
      );
      if (dbStreams.length > 0) {
        cache.set(streamKey, dbStreams, TTL_MS.stream);
        return dbStreams;
      }

      // Add or re-queue job
      const jobId = `job:streams:${this.name}:${mkvdramaId}`;
      const [job, queue] = await Promise.all([getJob(jobId), getJobQueue()]);
      const { total, wait } = queue;
      let description = `${total} in queue\nWait about ${wait} minutes`;
      if (job && job.status === JOB_STATUS.FAILED) {
        description = `Failed to get stream\nThis stream flow is not implemented yet\nAdmin will check this`;
      } else if (!job || job.status === JOB_STATUS.DONE) {
        await addJob({
          id: jobId,
          status: JOB_STATUS.PENDING,
          type: JOB_TYPE.MKVDRAMA_STREAM,
          data: JSON.stringify({ mkvdramaId, content }),
        });
        description = `${total + 1} in queue\nWait about ${wait + 1} minutes`;
      }
      return [
        {
          name: this.displayName,
          description,
          externalUrl: getOrigin(),
          behaviorHints: {
            notWebReady: true,
            filename: `${description}-${this.name}`,
          },
        },
      ];
    } catch (error) {
      handleError(error, this.logger, `Fail getStreams ${content.title}`);
      return [];
    }
  }

  async getItems(url: string): Promise<MkvdramaSeries[]> {
    try {
      this.logger.log(`GET items | ${url}`);
      const data = await this._fetchDirectAndFlareSolverr(url);
      if (!data) return [];
      const content =
        typeof data === "string" ? data : (data.solution?.response ?? "");
      if (!content) return [];
      const $ = cheerio.load(content);
      return $("article.bs")
        .toArray()
        .map((el) => {
          const $el = $(el);
          const a = $el.find("a.tip");
          const img = $el.find("img");
          const rawTitle = a.attr("title") || "";
          const link = a.attr("href") || "";
          const id = link.replace(/^\//, "").replace(/\/$/, "");
          const poster = img.attr("src") || img.attr("data-src") || "";
          const country = $el.find(".country").text().trim();
          const typeText = $el.find(".typez").text().trim();
          return {
            id,
            title: rawTitle,
            url: link,
            poster,
            type: (typeText.toLowerCase().includes("movie")
              ? "movie"
              : "series") as ContentType,
            country,
          };
        })
        .filter((item) => item.id && item.title && item.url);
    } catch (error) {
      handleError(error, this.logger, `getItems (${url})`);
      return [];
    }
  }

  async getDetailAndEpisodes(id: string): Promise<{
    detail: MetaDetail;
    episodes: MetaVideo[];
    links: { link: string; quality: string }[];
    response: FlareSolverrResponse;
    password: string | null;
  } | null> {
    try {
      const url = `${this.baseUrl}/${encodeURIComponent(id)}`;
      this.logger.log(`GET detail | ${url}`);
      const response = await getFlareSolverr(url, this.name, 10);
      const content = response?.solution?.response || "";
      if (!response || content.includes("Loading download")) {
        this.logger.error(`Not found detail from id | ${id}`);
        return null;
      }
      const $ = cheerio.load(content);
      const rawTitle = $("title").text().trim();
      const atIdx = rawTitle.indexOf(" at ");
      const fallbackTitle =
        atIdx > 0 ? rawTitle.slice(0, atIdx).trim() : rawTitle;
      const title = $("h1").text().trim() || fallbackTitle;
      const description = $(".entry-content p").first().text().trim();
      const thumbnail = $('meta[property="og:image"]').attr("content") || "";
      const releasedIso = safeIsoString($("time").first().text().trim());

      const detail: MetaDetail = {
        id: `${this.name}:${id}`,
        name: title,
        type: "series",
        description,
        poster: thumbnail,
        background: thumbnail,
        released: releasedIso,
      };

      const qualityBlocks = $("div.soraddlx").toArray();
      const ouoRedirectLinks: { link: string; quality: string }[] = [];
      let minEpisode = Infinity;
      let maxEpisode = 0;

      for (const qualityBlock of qualityBlocks) {
        const $qualityBlock = $(qualityBlock);
        const h3Text = $qualityBlock.find("h3").text() || "";
        const titleMatch = h3Text.match(/Episode\s+(\d+)\s*-\s*(\d+)/i);
        if (titleMatch) {
          const startEp = parseInt(titleMatch[1]!, 10);
          const endEp = parseInt(titleMatch[2]!, 10);
          if (startEp < minEpisode) minEpisode = startEp;
          if (endEp > maxEpisode) maxEpisode = endEp;
        }
        const linkBlocks = $qualityBlock.find("div.soraurlx").toArray();
        for (const linkBlock of linkBlocks) {
          const $linkBlock = $(linkBlock);
          const quality = $linkBlock.find("strong").text().trim();
          if (!quality) continue;
          $linkBlock.find("a").each((_, linkEl) => {
            const $a = $(linkEl);
            const ouoRedirectLink = $a.attr("href") || "";
            if ($a.text().trim().includes("Link 1") && ouoRedirectLink) {
              this.logger.log(
                `ouoRedirectLink ${ouoRedirectLink}, quality ${quality}`,
              );
              ouoRedirectLinks.push({ link: ouoRedirectLink, quality });
            }
          });
        }
      }

      const season = 1;
      const episodes: MetaVideo[] = [];
      const matchedQuality = ouoRedirectLinks.find((link) =>
        BEST_QUALITIES.includes(link.quality),
      );
      if (
        matchedQuality &&
        Number.isFinite(minEpisode) &&
        maxEpisode >= minEpisode
      ) {
        for (let ep = minEpisode; ep <= maxEpisode; ep++) {
          episodes.push({
            id: `${this.name}:${id}:${season}:${ep}`,
            title: `${detail.name} ${matchedQuality.quality}`,
            episode: ep,
            season,
            overview: `${matchedQuality.quality} Download`,
            released: releasedIso,
          });
        }
      }

      // Extract password from admin comment (first moderator comment)
      const password =
        $(".fe-role-badge--moderator")
          .first()
          .closest(".fe-comment-card")
          .find(".fe-comment-text")
          .attr("data-raw-body")
          ?.replace(/\*\*/g, "")
          .trim() || null;

      return {
        detail,
        episodes,
        links: ouoRedirectLinks,
        response,
        password,
      };
    } catch (error) {
      handleError(error, this.logger, `getDetailAndEpisodes failed`);
      return null;
    }
  }

  async getContentsFromPage(pageUrl: string): Promise<ContentDetail[]> {
    const response = await getFlareSolverr(pageUrl, this.name, 4);
    const content = response?.solution?.response || "";
    if (!response || content.includes("Preparing...")) {
      this.logger.error(`Not found content from page url | ${pageUrl}`);
      throw new MkvdramaError("No content from page url");
    }
    const $ = cheerio.load(content);
    const contents = $("article.bs")
      .toArray()
      .map((el): ContentDetail | null => {
        const $el = $(el);
        const $a = $el.find("a.tip");
        const href = $a.attr("href") || "";
        const id = href.replace(/^\//, "").replace(/\/$/, "");
        const title =
          $a.attr("title") ||
          $el.find("h2").attr("content") ||
          $el.find("h2").text().trim();
        if (!id || !title) return null;
        return {
          id,
          mkvdramaId: id,
          title,
          type: "series",
          year: new Date().getUTCFullYear(),
        };
      })
      .filter((item): item is ContentDetail => item !== null);
    this.logger.log(`Page ${pageUrl}: ${contents.length}`);
    return contents;
  }

  async runMkvdramaScrape(job: EJob) {
    const jobData: JobMkvdramaScrape = JSON.parse(job.data);
    const contents = await this.getContentsFromPage(jobData.pageUrl);
    const jobsToInsert = contents.map((content) => {
      const payload: JobMkvdramaStream = {
        mkvdramaId: content.id,
        content,
      };
      return {
        id: `job:streams:${this.name}:${content.mkvdramaId}`,
        status: JOB_STATUS.PENDING,
        type: JOB_TYPE.MKVDRAMA_STREAM,
        data: JSON.stringify(payload),
      };
    });
    await addJobs(jobsToInsert);
  }

  async runMkvdramaStream(job: EJob) {
    const jobData: JobMkvdramaStream = JSON.parse(job.data);
    const { mkvdramaId, content } = jobData;
    const providerContentId = `${this.name}:${mkvdramaId}`;

    const dbMkvdrama = await getMkvdrama(providerContentId);
    const ouos: (EOuoInsert & { quality: Quality })[] = [];
    for (const row of dbMkvdrama) {
      if (row.ouo) {
        ouos.push({ ...row.ouo, quality: row.quality as Quality });
      }
    }

    if (ouos.length === 0) {
      const data = await this.getDetailAndEpisodes(mkvdramaId);
      if (!data || data.links.length === 0) {
        throw new MkvdramaError("No data found");
      }
      const detail = data.detail;
      const bestLinks = data.links.filter((link) =>
        BEST_QUALITIES.includes(link.quality),
      );
      const links = await mapWithConcurrency(bestLinks, 2, async (link) => {
        const redirectUrl = new URL(link.link, this.baseUrl).toString();
        const ouoLink = await getRedirectedUrlCDP(
          redirectUrl,
          data.response?.solution?.cookies,
          data.response?.solution?.userAgent,
        );
        return { link: ouoLink, quality: link.quality };
      });

      const redirects = await Promise.all(
        links.map(async (link) => {
          const originalUrl = link.link;
          if (!originalUrl) return undefined;
          let redirectedUrl: string | undefined;
          let id: string | undefined;
          if (matchesAnyHost(originalUrl, OUO_HOSTS)) {
            redirectedUrl = await getOuoFinalUrl(originalUrl);
            id = getOuoId(originalUrl);
          } else if (
            matchesHost(originalUrl, VIEWCRATE_HOST) ||
            matchesHost(originalUrl, FILECRYPT_HOST) ||
            matchesHost(originalUrl, MKVDRAMA_HOST)
          ) {
            redirectedUrl = originalUrl;
            id = getOuoId(originalUrl);
          } else {
            redirectedUrl = originalUrl;
          }
          if (id && redirectedUrl) {
            return {
              id,
              originalUrl,
              redirectedUrl,
              password: data.password,
              quality: link.quality as Quality,
            };
          }
          return undefined;
        }),
      );

      for (const redirect of redirects) {
        if (redirect) ouos.push(redirect);
      }
      if (ouos.length === 0) throw new OuoError("No ouo links found");

      const syncContent = { ...content, title: detail.name };
      if (detail.poster) syncContent.thumbnail = detail.poster;
      await Promise.all([
        upsertOuos(ouos),
        ProviderService.syncContentAndProvider(
          syncContent,
          mkvdramaId,
          this.name,
        ),
      ]);
      await upsertMkvdramas(
        ouos.map((ouo) => ({
          id: uuidv7(),
          providerContentId,
          ouoId: ouo.id,
          quality: ouo.quality,
          ttl: TTL_MS.stream,
        })),
      );
    }

    const settled = await Promise.allSettled(
      ouos.map(async (ouo) => {
        const redirectedUrl = ouo.redirectedUrl;
        if (!redirectedUrl) {
          throw new MkvdramaError("No redirected url");
        }
        let urls: string[] = [];
        let episodes: EpisodeHoster[] = [];
        try {
          if (matchesHost(redirectedUrl, VIEWCRATE_HOST)) {
            const viewcrate = await getUrlsFromViewcrateDlc(redirectedUrl);
            urls = viewcrate.urls;
            episodes = viewcrate.episodes;
          } else if (matchesHost(redirectedUrl, FILECRYPT_HOST)) {
            const filecrypt = await getUrlsFromFilecrypt(redirectedUrl);
            urls = filecrypt.urls;
            episodes = filecrypt.episodes;
          } else if (matchesHost(redirectedUrl, MKVDRAMA_HOST)) {
            const mkvdrama = await getUrlsFromMkvdrama(redirectedUrl);
            urls = mkvdrama.urls;
            episodes = mkvdrama.episodes;
          } else {
            urls.push(redirectedUrl);
          }
        } catch (error) {
          handleError(error, this.logger, `Fail getUrls from container`);
          await ntfy(
            "yastream viewcrate/filecrypt failed",
            `${redirectedUrl}`,
            "min",
          );
          throw error;
        }
        return hosterToStream(
          urls,
          episodes,
          ouo.quality,
          providerContentId,
          this.name,
          mkvdramaId,
          "1",
        );
      }),
    );

    const streamRows = settled
      .filter(
        (r): r is PromiseFulfilledResult<ReturnType<typeof hosterToStream>> =>
          r.status === "fulfilled",
      )
      .flatMap((r) => r.value)
      .filter((s) => s !== undefined);

    if (streamRows.length === 0) {
      throw new MkvdramaError(`No streams resolved for ${mkvdramaId}`);
    }
    await upsertStream(streamRows);
  }

  async _fetchDirectAndFlareSolverr(
    url: string,
  ): Promise<string | FlareSolverrResponse | null> {
    try {
      const response = await this._fetchDirect(url);
      if (response) return response;
    } catch {
      // Fall through to FlareSolverr on Cloudflare 403 / RateLimitError
    }
    return await getFlareSolverr(url, this.name, 4);
  }

  async _fetchDirect(url: string): Promise<string | null> {
    return await axiosGet<string>(url);
  }
}
