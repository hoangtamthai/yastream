import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  MetaVideo,
  Stream,
  Subtitle,
} from "@stremio-addon/sdk";
import vm from "node:vm";
import { uuidv7 } from "uuidv7";
import { upsertStream } from "../db/queries.js";
import { StreamInsert } from "../db/schema/stream.js";
import { SubtitleInsert } from "../db/schema/subtitle.js";
import { Prefix, UserConfig } from "../lib/manifest.js";
import ProviderService from "../service/provider/provider-service.js";
import StreamService from "../service/resource/stream-service.js";
import SubtitleService from "../service/resource/subtitle-service.js";
import {
  checkLink,
  markStreamVerified,
} from "../service/resource/validate-link.js";
import { axiosGet } from "../utils/axios.js";
import { TTL_MS } from "../utils/cache.js";
import { buildCatalogPage } from "../service/provider/catalog.js";
import { RATE_LIMIT_DESCRIPTION, TICKCOUNTER_HOST } from "../utils/constant.js";
import { getOrigin } from "../utils/domain.js";
import { ENV } from "../utils/env.js";
import {
  handleProviderError,
  KisskhDetailError,
  KisskhEpisodeError,
  KisskhTokenError,
  RateLimitError,
} from "../utils/error.js";
import {
  formatStreamTitle,
  parseOrigin,
  safeParseYear,
} from "../utils/format.js";
import { matchTitle } from "../utils/fuse.js";
import { applyStreamInfoToRow, probeStreamInfo } from "../utils/info.js";
import { CountryCode, iso639FromCountryCode } from "../utils/language.js";
import { sanitizeUrl } from "../utils/logger.js";
import { createSingleflight } from "../utils/concurrency.js";
import {
  confirmedMiss,
  markIncomplete,
  recordFailure,
} from "../utils/operation.js";
import {
  isSafePublicUrl,
  matchesHost,
  urlExpiry,
} from "../utils/url-validation.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider, DeferCatalog } from "./provider.js";
import { tmdb } from "./tmdb.js";

export interface SearchResult {
  id: string;
  title: string;
  episodesCount: number;
  thumbnail: string;
}

interface KisskhCatalogData {
  data: KisskhCatalogItem[];
}
interface KisskhCatalogItem {
  episodesCount: number;
  thumbnail: string;
  id: number;
  title: string;
}
interface KisskhDetail {
  id: string;
  thumbnail: string;
  title: string;
  country: string;
  description: string;
  episodesCount: number;
  releaseDate: string;
  episodes: Episode[];
}
interface Episode {
  id: number;
  number: number;
  sub: number;
}
interface StreamResponse {
  Video: string;
  [key: string]: any;
}
interface SubResponse {
  src: string;
  label: string;
  land: string;
  default: boolean;
}

const KISSKH_COUNTRY: Record<string, string> = {
  Chinese: "1",
  Korean: "2",
  Japanese: "3",
  Hongkong: "4",
  Thai: "5",
  US: "6",
  Taiwanese: "7",
  Philippine: "8",
};

const COMMON_SCRIPT_REGEX =
  /<script[^>]+src=["']([^"']*common[^"']*)["'][^>]*>/i;
const NUMERIC_ID_REGEX = /^\d+$/;
const ALNUM_REGEX = /^[a-zA-Z0-9]+$/;

function safeIsoDate(dateStr?: string): { iso: string; year: number } {
  const parsed = dateStr ? new Date(dateStr) : new Date();
  if (Number.isNaN(parsed.getTime())) {
    const now = new Date();
    return { iso: now.toISOString(), year: now.getUTCFullYear() };
  }
  return { iso: parsed.toISOString(), year: safeParseYear(dateStr) };
}

export class KissKHScraperr extends BaseProvider {
  readonly baseUrl: string = "https://kisskh.co";
  getBaseUrl() {
    return selectKisskhUrl();
  }
  readonly supportedPrefix: Prefix[] = [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.KISSKH,
    Prefix.KISSBAE,
    Prefix.ONETOUCHTV,
  ];
  private readonly pageSize = 10;
  private readonly subGuid: string = "VgV52sWhwvBSf8BsM3BRY9weWiiCbtGp";
  private readonly viGuid: string = "62f176f3bb1b5b8e70e39932ad34a0c7";
  private getSearchUrl() {
    return this.getBaseUrl() + "/api/DramaList/Search?q=";
  }
  private getExploreUrl() {
    return this.getBaseUrl() + "/api/DramaList/List";
  }
  private getDetailUrl() {
    return this.getBaseUrl() + "/api/DramaList/Drama";
  }
  private getEpisodeUrl() {
    return this.getBaseUrl() + "/api/DramaList/Episode/{id}.png?kkey=";
  }
  private getSubUrl() {
    return this.getBaseUrl() + "/api/Sub/{id}?kkey=";
  }
  private readonly TYPE: Record<ContentType, string> = {
    series: "1",
    movie: "2",
    channel: "1",
    tv: "1",
  };
  private tokenJsCode: string | null = null;
  private readonly tokenScriptOnce = createSingleflight();
  private nsfwIds = new Set([
    13797, 13771, 13757, 13756, 13711, 13690, 13657, 13639, 13616, 13596, 13449,
    13398, 13377, 13373, 13372, 13370, 13446, 13399, 13371, 13306, 13295, 13286,
    13265, 13234, 13224, 13157, 13118, 13117, 13114, 13100, 13092, 13085, 13073,
    13055, 13054, 13048, 13041, 13030, 12977, 12934, 12939, 12938, 12937, 12936,
    12935, 12929, 12928, 12886, 12891, 12887, 12893, 12890, 12889, 12888, 12809,
    12808, 12662, 12660, 12639, 12563, 12519, 12518, 12517, 12516, 12515, 12514,
    12513, 12510, 12504, 12503, 12495, 12491, 12482, 12480, 12413, 12378, 12332,
    12331, 12330, 12314, 12286, 12285, 12284, 12200, 12179, 12177, 12131, 12130,
    12129, 12127, 12125, 12124, 12123, 12121, 12100, 12106, 12097, 12090, 11952,
    11951, 11943, 11915, 11873, 11849, 11834, 11832, 11819, 11790, 11782, 11781,
    11750, 11715, 11707, 11544, 11519, 11518, 11517, 11511, 11509, 11436, 10942,
    10761, 7968,
  ]);
  private kisskhTmdb = new Map([
    [12422, "307602"],
    [7102, "219882"],
    [12479, "241860"],
  ]);

  getKnownTmdbId(id: string) {
    return this.kisskhTmdb.get(Number(id));
  }

  async searchCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
    defer?: DeferCatalog,
  ): Promise<MetaPreview[]> {
    try {
      const { type, extra } = args;
      const search = extra.search;
      this.logger.log(`Search | ${search}`);
      if (!search) {
        this.logger.warn("Search term is required for search");
        return [];
      }
      const searchResults = await this.searchContent(
        search,
        type,
        undefined,
        undefined,
        false,
      );
      if (!searchResults[0]) return [];
      const filterResults = searchResults.filter((result) =>
        type === "series"
          ? result.episodesCount >= 1
          : result.episodesCount === 1,
      );
      return await buildCatalogPage(
        filterResults.map((item) => ({
          provider: this.name,
          externalId: String(item.id),
          prefix: Prefix.KISSKH,
          title: item.title,
          type,
          sitePoster: item.thumbnail,
          tmdbIdOverride: this.getKnownTmdbId(String(item.id)),
          saveToDb: false,
          isNsfw: this.nsfwIds.has(Number(item.id)),
          nsfwThumbnail: this.nsfwDefaultThumbnail,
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
        `Failed to search ${args.extra.search}`,
      );
      return [];
    }
  }

  /**
   * Search Last update of ongoing and complete
   */
  async getCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
    defer?: DeferCatalog,
  ): Promise<MetaPreview[]> {
    try {
      const { id, type, extra } = args;
      const skip = extra.skip;
      let t = this.TYPE[type];
      const ongoing = 1;
      const completed = 2;
      const hollywood = "4";
      const [_prefix, _typeStr, countryName] = id.split(".");
      if (countryName === "US") {
        t = hollywood;
      }
      const country = KISSKH_COUNTRY[countryName ?? "Korean"] ?? "2";
      const isDualStatus = type === "series" || t === hollywood;
      const pageSize = this.pageSize * (isDualStatus ? 2 : 1);
      const page = this.getPage(pageSize, skip);

      const exploreUrl = this.getExploreUrl();
      const urls: string[] = [];
      if (isDualStatus) {
        urls.push(
          `${exploreUrl}?page=${page}&type=${t}&sub=0&country=${country}&status=${ongoing}&order=2`,
        );
      }
      urls.push(
        `${exploreUrl}?page=${page}&type=${t}&sub=0&country=${country}&status=${completed}&order=2`,
      );

      const catalogDatas = await Promise.all(
        urls.map((url) => {
          this.logger.log(`GET catalog | ${url}`);
          return axiosGet<KisskhCatalogData>(url, undefined, 15 * 60_000);
        }),
      );

      const flatDatas = catalogDatas
        .filter((res): res is KisskhCatalogData => !!res?.data)
        .flatMap((res) => res.data);

      return await buildCatalogPage(
        flatDatas.map((item) => ({
          provider: this.name,
          externalId: String(item.id),
          prefix: Prefix.KISSKH,
          title: item.title,
          type,
          sitePoster: item.thumbnail,
          tmdbIdOverride: this.getKnownTmdbId(String(item.id)),
          saveToDb: true,
          isNsfw: this.nsfwIds.has(Number(item.id)),
          nsfwThumbnail: this.nsfwDefaultThumbnail,
          includeBackground: true,
          country: countryName,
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
      const targetId = content.kisskhId || content.id;
      const knownId =
        this.getKnownTmdbId(targetId) ?? content.tmdbId?.toString();
      const [response, known] = await Promise.all([
        this.getDetail(targetId),
        knownId ? tmdb.getDetailTmdb(knownId, type) : null,
      ]);
      const detail = response;
      let { iso: date, year } = safeIsoDate(detail.releaseDate);
      const tmdbDetail = knownId
        ? known
        : await tmdb.searchDetail(detail.title, type);
      const background = tmdbDetail?.background || detail.thumbnail;

      if (tmdbDetail) {
        year = tmdbDetail.year || year;
        date = `${year}-01-01T00:00:00.000Z`;
      }

      const season = 1;
      const videos: MetaVideo[] = (detail.episodes ?? []).map((ep) => ({
        id: `kisskh:${detail.id}:${season}:${ep.number}`,
        released: date,
        title: detail.title,
        type,
        description: tmdbDetail?.overview || detail.description,
        thumbnail: detail.thumbnail,
        background,
        season,
        episode: ep.number,
      }));
      const metaId = `${Prefix.KISSKH}:${detail.id}`;
      const meta: MetaDetail = {
        id: metaId,
        name: detail.title,
        logo: tmdbDetail?.logo ?? "",
        poster: detail.thumbnail,
        background,
        type,
        description: tmdbDetail?.overview || detail.description,
        country: detail.country,
        released: date,
        videos,
      };

      if (ENV.DATABASE_ENABLED) {
        ProviderService.saveMetadata(
          {
            id: metaId,
            title: detail.title,
            ttl: null,
            provider: this.name,
            externalId: detail.id.toString(),
            image: detail.thumbnail,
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
        `Failed to get meta ${content.title}`,
      );
      return null;
    }
  }

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    this.logger.log(`Stream | ${content.title} ${content.id}`);
    const { title, type, year, season, episode, kisskhId, altTitle } = content;
    try {
      if (kisskhId) {
        const dbStreams = await StreamService.getDbStreams(
          `${this.name}:${kisskhId}`,
          1,
          episode ?? 1,
          this.displayName,
          config,
        );
        if (dbStreams.length > 0) {
          return dbStreams;
        }
      }

      let streamId = kisskhId ?? "";
      let streamTitle = title;
      if (!streamId) {
        const searchResult = await this.searchContent(
          title,
          type,
          year,
          season,
          true,
          altTitle,
        );
        if (!searchResult[0]) {
          this.logger.log("No results");
          return [];
        }
        streamId = searchResult[0].id;
        streamTitle = searchResult[0].title;
      }

      const streams = await this.generateStreamsAndSubtitles(
        streamId,
        streamTitle,
        content,
        config,
      );
      return streams;
    } catch (error) {
      handleProviderError(
        error,
        this.logger,
        `Failed to get streams ${content.title}`,
      );
      if (error instanceof RateLimitError) {
        recordFailure("limited");
        return [
          {
            name: this.displayName,
            description: RATE_LIMIT_DESCRIPTION,
            externalUrl: getOrigin(),
            behaviorHints: {
              notWebReady: true,
              bingeGroup: `${this.displayName}`,
              filename: `${RATE_LIMIT_DESCRIPTION}-${this.name}`,
            },
          },
        ];
      }
      return [];
    }
  }

  async getSubtitles(content: ContentDetail): Promise<Subtitle[]> {
    try {
      let kisskhId = content.kisskhId;
      if (kisskhId) {
        const savedSubtitles = await SubtitleService.getSubtitlesFromDb(
          `${this.name}:${kisskhId}`,
          1,
          content.episode ?? 1,
        );
        if (savedSubtitles.length > 0) {
          return savedSubtitles;
        }
      } else {
        const search = await this.searchContent(
          content.title,
          content.type,
          content.year,
          content.season,
          true,
          content.altTitle,
        );
        if (!search[0]) return [];
        kisskhId = search[0].id;
      }

      const episodeData = await this._getEpisode(kisskhId, content.episode);
      const subtitles = await this._getSubtitles(
        episodeData.episodeId,
        kisskhId,
        content,
      );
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

  async searchContent(
    title: string,
    type: ContentType,
    year?: number,
    season?: number,
    filter: boolean = true,
    altTitle?: string,
  ): Promise<SearchResult[]> {
    if (type !== "series" && type !== "movie") return [];
    return await this._getShows(title, year, season, filter, altTitle);
  }

  async generateStreamsAndSubtitles(
    kisskhId: string,
    title: string,
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    const { episode, season, year } = content;
    const { episodeId } = await this._getEpisode(kisskhId, episode);
    const token = await this._getToken(episodeId, this.viGuid);
    const stream = await this._getStream(episodeId, token);
    if (!stream?.Video) return [];

    // Check rate limit BEFORE doing DB sync or probing
    if (stream.Video.includes(RATE_LIMIT_DESCRIPTION)) {
      throw new RateLimitError(content.title);
    }

    const url = this._fixUrl(stream.Video);
    if (matchesHost(url, TICKCOUNTER_HOST)) return [];

    const checked = await checkLink(url, undefined, {
      fullPlaylist: config.info,
    });
    if (checked.status !== "ok") {
      if (checked.status === "error") markIncomplete();
      return [];
    }

    const info = config.info
      ? await probeStreamInfo(url, undefined, checked.media)
      : undefined;

    const formatTitle = formatStreamTitle(title, year, season, episode, info);
    const streamDatas: Stream[] = [
      markStreamVerified(
        {
          url,
          name: this.displayName,
          description: formatTitle,
          behaviorHints: {
            notWebReady: true,
            bingeGroup: `${this.displayName}`,
            filename: `${formatTitle}-${this.name}`,
          },
        },
        { skipProbe: true },
      ),
    ];
    if (ENV.DATABASE_ENABLED) {
      const streamRow: StreamInsert = {
        id: uuidv7(),
        providerContentId: `${this.name}:${kisskhId}`,
        provider: this.name,
        externalId: kisskhId.toString(),
        season: "1",
        episode: episode?.toString() ?? "1",
        url,
        ttl: TTL_MS.stream,
      };
      applyStreamInfoToRow(streamRow, info);
      ProviderService.enqueueSync(
        content,
        kisskhId,
        this.name,
        "stream",
        async () => {
          streamRow.ttl = Math.min(TTL_MS.stream, urlExpiry(url) - Date.now());
          if (streamRow.ttl > 0) await upsertStream([streamRow]);
        },
      );
    }
    return streamDatas;
  }

  private async _loadTokenJsCode(): Promise<string> {
    if (this.tokenJsCode) return this.tokenJsCode;
    const load = async () => {
      const baseUrl = this.getBaseUrl();
      const html = await axiosGet<string>(`${baseUrl}/index.html`);
      if (!html) {
        throw new KisskhTokenError(
          `Failed to fetch index.html for token generation`,
        );
      }
      const scriptSrc = COMMON_SCRIPT_REGEX.exec(html)?.[1];
      if (!scriptSrc) {
        throw new KisskhTokenError(
          `Failed to find common script in index.html`,
        );
      }
      const scriptUrl = new URL(scriptSrc, baseUrl);
      if (scriptUrl.origin !== baseUrl) {
        throw new KisskhTokenError(
          `Refusing cross-origin token script: ${sanitizeUrl(scriptUrl.toString())}`,
        );
      }
      const jsCode = await axiosGet<string>(scriptUrl.toString());
      if (!jsCode) {
        throw new KisskhTokenError(`Failed to fetch token script ${scriptSrc}`);
      }
      this.tokenJsCode = jsCode;
      return jsCode;
    };
    return this.tokenScriptOnce("script", load);
  }

  private async _getToken(episodeId: string, uid: string): Promise<string> {
    if (!NUMERIC_ID_REGEX.test(episodeId) || !ALNUM_REGEX.test(uid)) {
      throw new KisskhTokenError(`Invalid token parameters`);
    }

    const jsCode = await this._loadTokenJsCode();
    const sandboxCode = `
      ${jsCode};
      _0x54b991(${episodeId}, null, "2.8.10", "${uid}", 4830201, "kisskh", "kisskh", "kisskh", "kisskh", "kisskh", "kisskh");
    `;

    try {
      const context = vm.createContext(Object.create(null));
      const token = vm.runInContext(sandboxCode, context, { timeout: 1000 });
      if (!token || typeof token !== "string") {
        this.tokenJsCode = null;
        throw new KisskhTokenError(`Token generation failed`);
      }
      return token;
    } catch (e) {
      this.tokenJsCode = null;
      throw new KisskhTokenError(`Token generation failed | ${e}`);
    }
  }

  private async _getShows(
    title: string,
    year?: number,
    season?: number,
    isFilter: boolean = true,
    altTitle?: string,
  ): Promise<SearchResult[]> {
    const url = `${this.getSearchUrl()}${encodeURIComponent(title)}&type=0`;
    this.logger.log(`GET search | ${url}`);
    const searchData = await axiosGet<SearchResult[]>(
      url,
      undefined,
      isFilter ? 0 : 15 * 60_000,
    );
    if (!searchData) return [];
    if (isFilter && Array.isArray(searchData) && !searchData.length) {
      confirmedMiss();
      return [];
    }
    if (!isFilter) return searchData;
    try {
      const show = matchTitle(searchData, title, year, season, altTitle);
      if (!show.length) confirmedMiss();
      this.logger.debug(`SeriesId/MovieId | ${JSON.stringify(show[0]?.id)}`);
      return show;
    } catch {
      confirmedMiss();
      return [];
    }
  }

  public async getDetail(kisskhId: string): Promise<KisskhDetail> {
    const url = `${this.getDetailUrl()}/${encodeURIComponent(kisskhId)}`;
    this.logger.log(`GET detail | ${url}`);
    const episodesData = await axiosGet<KisskhDetail>(url, {
      headers: this.headers,
    });
    if (episodesData) return episodesData;
    throw new KisskhDetailError(`Not found detail from id | ${kisskhId}`);
  }

  private async _getEpisode(
    seriesId: string,
    episode: number = 1,
  ): Promise<{ episodeId: string; kisskhDetail: KisskhDetail }> {
    const detail = await this.getDetail(seriesId.toString());
    const episodes = detail?.episodes ?? [];
    if (
      !detail ||
      detail.episodesCount === undefined ||
      episodes.length === 0
    ) {
      throw new KisskhEpisodeError("No episode data found");
    }
    const episodeCount = detail.episodesCount;
    const fallbackEpisodeData = episodes[episodeCount - episode];
    const episodeData =
      episodes.find((ep) => ep.number == episode) || fallbackEpisodeData;

    const episodeId = episodeData?.id;
    if (!episodeId) {
      throw new KisskhEpisodeError(
        `Episode ID not found ${this.name}:${seriesId}:${episode}`,
      );
    }
    this.logger.debug(`EpisodeId | ${episodeId}`);
    return { episodeId: episodeId.toString(), kisskhDetail: detail };
  }

  private async _getStream(episodeId: string, token: string) {
    const url = this.getEpisodeUrl().replace("{id}", episodeId) + token;
    this.logger.log(`GET stream | ${sanitizeUrl(url)}`);
    try {
      const stream = await axiosGet<StreamResponse>(url, { timeout: 15000 }, 0);
      if (!stream) {
        markKisskhUrlFail(url);
        return null;
      }
      if (this.logger.isDebugEnabled())
        this.logger.debug(`Stream URL | ${sanitizeUrl(stream.Video)}`);
      markKisskhUrlSuccess(url);
      return stream;
    } catch (error) {
      markKisskhUrlFail(url);
      if (error instanceof RateLimitError) {
        return { Video: RATE_LIMIT_DESCRIPTION };
      }
      handleProviderError(error, this.logger, `Fail to get stream`);
      return null;
    }
  }

  private async _getSubtitles(
    episodeId: string,
    kisskhId: string,
    content: ContentDetail,
  ): Promise<Subtitle[]> {
    const { episode } = content;
    const token = await this._getToken(episodeId, this.subGuid);
    const subtitleUrl = this.getSubUrl().replace("{id}", episodeId) + token;
    this.logger.log(`GET subtitles | ${sanitizeUrl(subtitleUrl)}`);
    const subtitleDatas = await axiosGet<SubResponse[]>(
      subtitleUrl,
      undefined,
      0,
    );
    if (!subtitleDatas) return [];

    const subtitles: Subtitle[] = [];
    subtitleDatas.forEach(({ land, src }, index) => {
      if (!src || !isSafePublicUrl(src) || urlExpiry(src) <= Date.now()) return;
      subtitles.push({
        id: `${this.name}-${index}`,
        lang: iso639FromCountryCode(land as CountryCode) || "mul",
        url: this._needsDecryption(src) ? this._createSubtitleUrl(src) : src,
        label: this.name,
      });
    });

    if (subtitles.length && ENV.DATABASE_ENABLED) {
      const rows: SubtitleInsert[] = subtitles.map((sub) => ({
        ...sub,
        id: uuidv7(),
        providerContentId: `${this.name}:${kisskhId}`,
        season: "1",
        episode: String(episode ?? 1),
        ttl: TTL_MS.stream,
      }));
      ProviderService.enqueueSync(
        content,
        kisskhId,
        this.name,
        "subtitles",
        () => SubtitleService.syncSubtitles(rows, this.name, kisskhId, episode),
      );
    }
    this.logger.log(`Subtitles found | ${subtitles.length}`);
    return subtitles;
  }

  private _needsDecryption(url: string): boolean {
    const lowerUrl = (url.split("?")[0] || url).toLowerCase();
    return lowerUrl.includes(".txt");
  }

  private _createSubtitleUrl(originalUrl: string): string {
    return `${getOrigin()}/subtitle/${encodeURIComponent(originalUrl)}`;
  }

  private _fixUrl(url: string): string {
    if (!url.startsWith("http")) {
      return `https:${url}`;
    }
    return url;
  }
}

interface UrlMetrics {
  success: number;
  fail: number;
  lastUsed: number;
}

const kisskhMetrics = new Map<string, UrlMetrics>();

function getNormalizedKisskhUrls(): string[] {
  return ENV.KISSKH_URLS.map((u) => {
    try {
      return parseOrigin(u);
    } catch {
      return u;
    }
  });
}

export function selectKisskhUrl(): string {
  const urls = getNormalizedKisskhUrls();
  for (const url of urls) {
    const metrics = kisskhMetrics.get(url);
    if (!metrics || metrics.fail === 0) {
      return url;
    }
  }
  if (Math.random() < 0.2) {
    const randomIndex = Math.floor(Math.random() * urls.length);
    return urls[randomIndex]!;
  }
  const sorted = urls
    .map((url) => ({
      url,
      metrics: kisskhMetrics.get(url),
    }))
    .sort((a, b) => {
      const aScore =
        ((a.metrics?.success ?? 0) + 1) / ((a.metrics?.fail ?? 0) + 1);
      const bScore =
        ((b.metrics?.success ?? 0) + 1) / ((b.metrics?.fail ?? 0) + 1);
      return bScore - aScore;
    });
  return sorted[0]?.url || "https://kisskh.co";
}

export function getKisskhMetrics(): Map<string, UrlMetrics> {
  return kisskhMetrics;
}

function recordKisskhMetric(url: string, field: "success" | "fail"): void {
  let host: string;
  try {
    host = parseOrigin(url);
  } catch {
    return;
  }
  const metrics = kisskhMetrics.get(host) ?? {
    success: 0,
    fail: 0,
    lastUsed: 0,
  };
  metrics[field]++;
  // Decay counters so stale success history does not prevent failover
  if (metrics.success + metrics.fail >= 200) {
    metrics.success = Math.floor(metrics.success * 0.9);
    metrics.fail = Math.floor(metrics.fail * 0.9);
  }
  metrics.lastUsed = Date.now();
  kisskhMetrics.set(host, metrics);
}

export function markKisskhUrlSuccess(url: string): void {
  recordKisskhMetric(url, "success");
}

export function markKisskhUrlFail(url: string): void {
  recordKisskhMetric(url, "fail");
}
