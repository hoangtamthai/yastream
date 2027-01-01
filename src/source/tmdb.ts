import { ContentType } from "@stremio-addon/sdk";
import { AxiosRequestConfig } from "axios";
import { axiosGet } from "../utils/axios.js";
import { cache, cacheEvent, TTL_MS } from "../utils/cache.js";
import { createSingleflight } from "../utils/concurrency.js";
import { hashSHA256 } from "../utils/crypto.js";
import {
  currentOperation,
  markIncomplete,
  Operation,
  recordFailure,
  withOperation,
} from "../utils/operation.js";
import { TMDB_HOST } from "../utils/constant.js";
import { ENV } from "../utils/env.js";
import { handleError, TmdbError } from "../utils/error.js";
import { extractTitle, normalize, safeParseYear } from "../utils/format.js";
import {
  isCandidateAllowed,
  MIN_TITLE_SIMILARITY,
  parseCatalogTitle,
  resolveCatalogCountry,
  titleSimilarity,
} from "../utils/title-variants.js";
import { matchTitle } from "../utils/fuse.js";
import { sanitizeUrl } from "../utils/logger.js";
import { getProxyUrl } from "../utils/proxy/proxy.js";
import { BaseMeta, ContentDetail } from "./meta.js";
import { Provider } from "./provider.js";

export interface TmdbFindResponse {
  movie_results: TmdbMovieResult[];
  person_results: any[];
  tv_results: TmdbTvResult[];
  tv_episode_results: any[];
  tv_season_results: any[];
}

export interface TmdbMovieImagesExternalId extends TmdbMovieResult {
  images?: TmdbTvImages;
  external_ids?: TmdbExternalID;
}
export interface TmdbTvImagesExternalId extends TmdbTvResult {
  images?: TmdbTvImages;
  external_ids?: TmdbExternalID;
}

export interface TmdbTvResult {
  id: number;
  imdb_id?: string | null;
  original_language?: string;
  origin_country?: string[];
  name: string;
  original_name: string;
  overview: string;
  first_air_date: string;
  poster_path: string | null;
  backdrop_path?: string | null;
}
export interface TmdbTvImages {
  backdrops?: TmdbTvImage[];
  logos?: TmdbTvImage[];
  posters?: TmdbTvImage[];
}
interface TmdbTvImage {
  aspect_ratio: number;
  height: number;
  iso_3166_1: string;
  iso_639_1: string | null;
  file_path: string;
  vote_average: number;
  vote_count: number;
  width: number;
}

interface TmdbExternalID {
  id: number;
  imdb_id: string | null;
  freebase_mid: string | null;
  freebase_id: string | null;
  tvdb_id: number | null;
  tvrage_id: number | null;
  wikidata_id: string | null;
  facebook_id: string | null;
  instagram_id: string | null;
  twitter_id: string | null;
}

export interface TmdbMovieResult {
  id: number;
  imdb_id?: string | null;
  original_language?: string;
  origin_country?: string[];
  title: string;
  original_title: string;
  overview: string;
  release_date: string;
  poster_path: string | null;
  backdrop_path?: string | null;
}

interface TmdbSearchResponse<T> {
  results: T[];
}

const IMDB_ID_REGEX = /^tt\d+$/;
const NUMERIC_ID_REGEX = /^\d+$/;

type Media = "movie" | "series";
type RecordData = TmdbMovieImagesExternalId | TmdbTvImagesExternalId;
type Mapping = { imdbId?: string; tvdbId?: number };
type Images = {
  secure_base_url: string;
  poster_sizes: string[];
  logo_sizes: string[];
  backdrop_sizes: string[];
};
const language = "en-US";
const once = createSingleflight((key) => cacheEvent(key, "shared"));
const media = (type: ContentType): Media =>
  type === "series" ? "series" : "movie";
const path = (type: ContentType) => (type === "series" ? "tv" : "movie");
const keyFor = (type: ContentType, id: string | number) =>
  `tmdb:${language}:${media(type)}:${id}`;

async function shared<T>(key: string, load: () => Promise<T>) {
  // Keep the lookup outcome separate from other titles on the initiating
  // page. Every page sharing a failed search must remain eligible to retry.
  const { value, operation } = await once(key, async () => {
    const operation: Operation = {
      background: currentOperation()?.background ?? false,
    };
    const value = await withOperation(operation, load);
    return { value, operation };
  });
  if (operation.failure) recordFailure(operation.failure);
  if (operation.incomplete) markIncomplete();
  return value;
}

function chooseCandidate(
  candidates: ContentDetail[],
  title: string,
  year?: number,
  country?: string,
) {
  const rank = (item: ContentDetail) =>
    (year && item.year ? Math.abs(year - item.year) * 2 : year ? 4 : 0) +
    (country && !item.originCountries?.includes(country) ? 1 : 0);
  const plausible = candidates
    .filter((item) => !year || !item.year || Math.abs(year - item.year) <= 1)
    .sort((a, b) => rank(a) - rank(b));
  if (!plausible.length) return null;
  try {
    const [match] = matchTitle(plausible, title, year);
    if (!match) return null;
    const query = normalize(title);
    const exact = (item: ContentDetail) =>
      [item.title, item.altTitle].some((t) => t && normalize(t) === query);
    // Never persist an arbitrary remake when date and origin cannot disambiguate it.
    if (
      exact(match) &&
      plausible.some(
        (other) =>
          other !== match &&
          other.tmdbId !== match.tmdbId &&
          rank(other) === rank(match) &&
          exact(other),
      )
    )
      return null;
    return match;
  } catch {
    return null;
  }
}

class TMDBService extends BaseMeta {
  private apiKey: string = ENV.TMDB_API_KEY;
  private baseUrl: string = `https://${TMDB_HOST}/3`;
  private images: Images = {
    secure_base_url: "https://image.tmdb.org/t/p/",
    poster_sizes: ["w500"],
    logo_sizes: ["w500"],
    backdrop_sizes: ["w780"],
  };
  private configUntil = 0;

  async warmConfiguration() {
    if (this.configUntil > Date.now()) return;
    await shared("tmdb:configuration", async () => {
      const { images } = await this._getRequest<{ images: Images }>(
        "/configuration",
      );
      if (
        !images?.secure_base_url?.startsWith("https://") ||
        ![images.poster_sizes, images.logo_sizes, images.backdrop_sizes].every(
          (list) => Array.isArray(list) && list.length,
        )
      )
        return;
      this.images = images;
      this.configUntil = Date.now() + 7 * TTL_MS.content;
    });
  }

  private image(
    file: string | null | undefined,
    kind: "poster" | "logo" | "backdrop",
  ): string {
    if (!file?.startsWith("/")) return "";
    const sizes = this.images[`${kind}_sizes`];
    const preferred = kind === "backdrop" ? "w780" : "w500";
    const size = sizes.includes(preferred)
      ? preferred
      : sizes.includes("original")
        ? "original"
        : sizes[0];
    return `${this.images.secure_base_url.replace(/\/$/, "")}/${size}${file}`;
  }

  private mapTmdbRecord(record: RecordData, type: Media): ContentDetail {
    const title = "name" in record ? record.name : record.title;
    const alternate =
      "name" in record ? record.original_name : record.original_title;
    const date = "name" in record ? record.first_air_date : record.release_date;
    const detail: ContentDetail = {
      id: String(record.id),
      type,
      title: title || alternate,
      overview: record.overview,
      year: safeParseYear(date, 0),
      tmdbId: record.id,
      thumbnail: this.image(record.poster_path, "poster"),
    };
    if (alternate && alternate !== title) detail.altTitle = alternate;
    if (record.original_language)
      detail.originalLanguage = record.original_language;
    if (record.origin_country) detail.originCountries = record.origin_country;
    const imdb = record.external_ids?.imdb_id ?? record.imdb_id;
    if (imdb && IMDB_ID_REGEX.test(imdb)) detail.imdbId = imdb;
    if (record.external_ids?.tvdb_id && type === "series")
      detail.tvdbId = record.external_ids.tvdb_id;
    const pick = (items: TmdbTvImage[] = []) => {
      for (const lang of ["en", record.original_language, null]) {
        const image = items.find((item) => item.iso_639_1 === lang);
        if (image?.file_path) return image.file_path;
      }
      return items[0]?.file_path;
    };
    const logo = this.image(pick(record.images?.logos), "logo");
    const background = this.image(
      pick(record.images?.backdrops) || record.backdrop_path,
      "backdrop",
    );
    if (logo) detail.logo = logo;
    if (background) detail.background = background;
    return detail;
  }

  private remember(detail: ContentDetail, full = false) {
    const key = keyFor(detail.type, detail.tmdbId!);
    if (detail.imdbId || detail.tvdbId)
      this.saveIds(detail.type, detail.tmdbId!, detail);
    cache.set(key, detail, TTL_MS.content);
    if (full) cache.set(`${key}:full`, detail, TTL_MS.content);
    return detail;
  }

  private saveIds(
    type: ContentType,
    id: number,
    found: Mapping,
    confirmed = false,
  ) {
    const key = keyFor(type, id);
    const ids = { ...cache.get<Mapping>(`${key}:ids`) };
    if (found.imdbId) {
      ids.imdbId = found.imdbId;
      cache.set(keyFor(type, found.imdbId), id, TTL_MS.content);
    }
    if (found.tvdbId && type === "series") {
      ids.tvdbId = found.tvdbId;
      cache.set(keyFor(type, `tvdb:${found.tvdbId}`), id, TTL_MS.content);
    }
    if (ids.imdbId || ids.tvdbId) cache.set(`${key}:ids`, ids, TTL_MS.content);
    if (!ids.imdbId && confirmed) cache.set(`${key}:no-imdb`, true, 5 * 60_000);
    return ids;
  }

  cachedPreview(id: number, type: ContentType): ContentDetail | null {
    const key = keyFor(type, id);
    const preview = cache.get<ContentDetail>(key);
    return preview ? { ...preview, ...cache.get<Mapping>(`${key}:ids`) } : null;
  }

  cachedIds(id: number, type: ContentType) {
    return cache.get<Mapping>(`${keyFor(type, id)}:ids`);
  }

  async externalIds(id: number, type: ContentType): Promise<Mapping | null> {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const key = keyFor(type, id);
    const saved = this.cachedIds(id, type);
    if (saved?.imdbId || cache.get(`${key}:no-imdb`)) return saved ?? {};
    return shared(`${key}:ids`, async () => {
      try {
        const result = await this._getRequest<TmdbExternalID>(
          `/${path(type)}/${id}/external_ids`,
        );
        if (result.id !== id || !("imdb_id" in result)) return null;
        const ids: Mapping = {};
        if (result.imdb_id && IMDB_ID_REGEX.test(result.imdb_id))
          ids.imdbId = result.imdb_id;
        if (type === "series" && result.tvdb_id) ids.tvdbId = result.tvdb_id;
        return this.saveIds(type, id, ids, true);
      } catch (error) {
        handleError(error, this.logger, "External IDs");
        return null;
      }
    });
  }

  // Search results already contain titles, dates, descriptions and basic art.
  async searchPreview(
    search: string,
    type: ContentType,
    year?: number,
    country?: string,
  ): Promise<ContentDetail | null> {
    const extracted = extractTitle(search);
    const title = extracted.title.trim();
    const normalized = normalize(title);
    if (!normalized || /^(?:19|20)\d\d$/.test(normalized)) return null;
    const premiere =
      type === "series" && (extracted.season ?? 1) > 1
        ? undefined
        : safeParseYear(extracted.year ?? year, 0) || undefined;
    const key = keyFor(
      type,
      `search:${hashSHA256(JSON.stringify([normalized, premiere, country]))}`,
    );
    const id = cache.get<number>(key);
    if (id === 0) return null;
    const cached = id && this.cachedPreview(id, type);
    if (cached) return cached;
    return shared(key, async () => {
      try {
        const searchOnce = async (filter?: number) => {
          const params: Record<string, string> = { query: title, language };
          if (filter)
            params[
              type === "series" ? "first_air_date_year" : "primary_release_year"
            ] = String(filter);
          const data = await this._getRequest<TmdbSearchResponse<RecordData>>(
            `/search/${path(type)}`,
            params,
          );
          if (!Array.isArray(data.results))
            throw new TmdbError("Invalid search");
          const candidates = data.results
            .filter(
              (item) =>
                item.id &&
                ("name" in item
                  ? item.name || item.original_name
                  : item.title || item.original_title),
            )
            .map((item) => this.mapTmdbRecord(item, media(type)));
          return chooseCandidate(candidates, title, premiere, country);
        };
        let found = await searchOnce(premiere);
        if (!found && premiere) found = await searchOnce();
        cache.set(key, found?.tmdbId ?? 0, found ? TTL_MS.content : 60_000);
        if (!found) return null;
        return this.remember({
          ...found,
          ...this.cachedIds(found.tmdbId!, type),
        });
      } catch (error) {
        markIncomplete();
        handleError(error, this.logger, `Search ${type}`);
        return null;
      }
    });
  }

  async searchDetail(search: string, type: ContentType, year?: number) {
    const preview = await this.searchPreview(search, type, year);
    if (!preview) return null;
    return (await this.getDetailTmdb(String(preview.tmdbId), type)) ?? preview;
  }

  findDetailImdb(id: string, type: ContentType) {
    return this.find(id, type, "imdb_id");
  }

  findDetailTvdb(id: string, type: ContentType) {
    return this.find(id, type, "tvdb_id");
  }

  private async find(
    id: string,
    type: ContentType,
    source: "imdb_id" | "tvdb_id",
  ): Promise<ContentDetail | null> {
    const imdb = source === "imdb_id";
    if (
      imdb
        ? !IMDB_ID_REGEX.test(id)
        : type !== "series" || !NUMERIC_ID_REGEX.test(id)
    )
      return null;
    const key = keyFor(type, imdb ? id : `tvdb:${id}`);
    const mapped = cache.get<number>(key);
    if (mapped === 0) return null;
    const cached = mapped && this.cachedPreview(mapped, type);
    if (cached) return { ...cached, id };
    return shared(key, async () => {
      try {
        const response = await this._getRequest<TmdbFindResponse>(
          `/find/${id}`,
          { external_source: source, language },
        );
        const list =
          type === "series" ? response.tv_results : response.movie_results;
        const record = list?.[0];
        if (!record?.id) {
          if (Array.isArray(list) && !list.length) cache.set(key, 0, 60_000);
          return null;
        }
        const detail = this.mapTmdbRecord(record, media(type));
        if (imdb) detail.imdbId = id;
        else detail.tvdbId = Number(id);
        this.remember(detail);
        return { ...detail, id };
      } catch (error) {
        handleError(error, this.logger, `Find ${type}`);
        return null;
      }
    });
  }

  /**
   * Catalog lookup: the regular search first, then a stricter-but-wider
   * fallback only when it finds nothing, so existing matches never change.
   */
  async searchCatalogDetail(
    rawTitle: string,
    type: ContentType,
    options: {
      query?: string | undefined;
      year?: number | undefined;
      country?: string | undefined;
    } = {},
  ): Promise<ContentDetail | null> {
    const detail = await this.searchDetail(
      options.query ?? rawTitle,
      type,
      options.year,
    );
    if (detail) return detail;
    return await this.searchDetailFallback(
      rawTitle,
      type,
      options.country,
      options.year,
    );
  }

  /**
   * Lightweight fallback preview for catalog titles the regular search misses:
   * strips edition labels ("(Uncut Version)", "(BL)"...), season subtitles,
   * bilingual " - " titles; allows +-1 year; checks original and alternative
   * titles; filters by the catalog's country. Never switches movie <-> series.
   */
  async searchPreviewFallback(
    rawTitle: string,
    type: ContentType,
    country?: string | undefined,
    year?: number | undefined,
  ): Promise<ContentDetail | null> {
    const fallbackYear = safeParseYear(year, 0) || undefined;
    const countryKey = resolveCatalogCountry(country)?.country ?? country ?? "";
    const key = keyFor(
      type,
      `fallback:${hashSHA256(JSON.stringify([rawTitle, fallbackYear, countryKey]))}`,
    );
    const id = cache.get<number>(key);
    if (id === 0) return null;
    const cached = id && this.cachedPreview(id, type);
    if (cached) return cached;
    return shared(key, async () => {
      try {
        const { preview, cacheable } = await this._findFallbackPreview(
          rawTitle,
          type,
          country,
          fallbackYear,
        );
        if (!cacheable) markIncomplete();
        if (preview) {
          cache.set(key, preview.tmdbId!, TTL_MS.content);
          return this.remember({
            ...preview,
            ...this.cachedIds(preview.tmdbId!, type),
          });
        }
        if (cacheable) cache.set(key, 0, TTL_MS.content);
        return null;
      } catch (error) {
        markIncomplete();
        handleError(error, this.logger, `Fallback search ${rawTitle}`);
        return null; // do not cache errors
      }
    });
  }

  /**
   * Full-detail fallback wrapper for catalog titles the regular search misses.
   */
  async searchDetailFallback(
    rawTitle: string,
    type: ContentType,
    country?: string | undefined,
    year?: number | undefined,
  ): Promise<ContentDetail | null> {
    const preview = await this.searchPreviewFallback(
      rawTitle,
      type,
      country,
      year,
    );
    if (!preview?.tmdbId) return null;
    return await this.getDetailTmdb(String(preview.tmdbId), type);
  }

  private async _findFallbackPreview(
    rawTitle: string,
    type: ContentType,
    country?: string | undefined,
    fallbackYear?: number | undefined,
  ): Promise<{ preview: ContentDetail | null; cacheable: boolean }> {
    const kind = path(type);
    const parsed = parseCatalogTitle(rawTitle, type);
    const parsedForFilter = {
      year: parsed.year ?? fallbackYear,
      season: parsed.season,
    };
    let hadAltTitleError = false;
    for (const variant of parsed.variants) {
      const response = await this._getRequest<TmdbSearchResponse<RecordData>>(
        `/search/${kind}`,
        { query: variant.title, include_adult: "true" },
      );
      if (!Array.isArray(response.results)) {
        throw new TmdbError("Invalid search");
      }
      const allowed = response.results.slice(0, 8).filter((result) => {
        if (!result.id) return false;
        const date =
          ("name" in result ? result.first_air_date : result.release_date) ||
          "";
        const yearMatch = /^(\d{4})/.exec(date);
        const candidateYear = yearMatch?.[1]
          ? parseInt(yearMatch[1], 10)
          : undefined;
        return isCandidateAllowed(
          {
            year: candidateYear,
            originCountry: result.origin_country,
            originalLanguage: result.original_language,
          },
          parsedForFilter,
          variant,
          kind,
          country,
        );
      });

      let best: { result: RecordData; score: number } | null = null;
      for (const result of allowed) {
        const names = (
          "name" in result
            ? [result.name, result.original_name]
            : [result.title, result.original_title]
        ).filter((name): name is string => !!name);
        const score = Math.max(
          0,
          ...names.map((name) => titleSimilarity(variant.title, name)),
        );
        if (score >= MIN_TITLE_SIMILARITY && (!best || score > best.score)) {
          best = { result, score };
        }
      }
      // Weak variants (subtitle dropped) must match the main title.
      if (!best && !variant.weak) {
        for (const result of allowed.slice(0, 5)) {
          const altTitles = await this.getAlternativeTitles(kind, result.id);
          if (altTitles === null) {
            hadAltTitleError = true;
            continue;
          }
          const score = Math.max(
            0,
            ...altTitles.map((alt) => titleSimilarity(variant.title, alt)),
          );
          if (score >= MIN_TITLE_SIMILARITY) {
            best = { result, score };
            break;
          }
        }
      }
      if (best) {
        this.logger.log(
          `Fallback found | ${rawTitle} -> ${kind} ${best.result.id} (${variant.title}, ${best.score})`,
        );
        return {
          preview: this.mapTmdbRecord(best.result, media(type)),
          cacheable: true,
        };
      }
    }
    return { preview: null, cacheable: !hadAltTitleError };
  }

  private async getAlternativeTitles(
    kind: "tv" | "movie",
    id: number,
  ): Promise<string[] | null> {
    try {
      const data = await this._getRequest<{
        results?: { title: string }[];
        titles?: { title: string }[];
      }>(`/${kind}/${id}/alternative_titles`);
      return (data.results ?? data.titles ?? [])
        .map((alt) => alt.title)
        .filter(Boolean);
    } catch {
      return null;
    }
  }
  async getDetailTmdb(
    id: string,
    type: ContentType,
    mode: "basic" | "full" = "full",
  ): Promise<ContentDetail | null> {
    if (!NUMERIC_ID_REGEX.test(id)) return null;
    const key = keyFor(type, id);
    const full = cache.get<ContentDetail>(`${key}:full`);
    if (full) return { ...full, ...this.cachedIds(Number(id), type) };
    const preview = this.cachedPreview(Number(id), type);
    if (mode === "basic" && preview) return preview;
    return shared(`${key}:${mode}`, async () => {
      try {
        const params: Record<string, string> = { language };
        const known = this.cachedIds(Number(id), type);
        if (mode === "full") {
          params.append_to_response =
            type === "series" && !known?.imdbId
              ? "images,external_ids"
              : "images";
          params.include_image_language = [
            ...new Set(
              ["en", preview?.originalLanguage, "null"].filter(Boolean),
            ),
          ].join(",");
        }
        const data = await this._getRequest<RecordData>(
          `/${path(type)}/${id}`,
          params,
        );
        if (!data.id || data.id !== Number(id)) return null;
        const detail = { ...known, ...this.mapTmdbRecord(data, media(type)) };
        if (
          !detail.imdbId &&
          (data.external_ids?.imdb_id === null ||
            (type === "movie" && data.imdb_id === null))
        ) {
          this.saveIds(type, data.id, detail, true);
        }
        return this.remember(detail, mode === "full" && !!data.images);
      } catch (error) {
        handleError(error, this.logger, `Get ${type} details`);
        return null;
      }
    });
  }

  // Request with auth
  private async _getRequest<T>(
    endpoint: string,
    params: Record<string, string> = {},
  ): Promise<T> {
    const queryParams = new URLSearchParams(params);
    let url = `${this.baseUrl}${endpoint}`;
    if (queryParams.size > 0) {
      url += `${url.includes("?") ? "&" : "?"}${queryParams}`;
    }
    url = getProxyUrl(url);
    const config: AxiosRequestConfig = {
      headers: {
        "User-Agent": ENV.USER_AGENT,
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
    };
    this.logger.log(`GET | ${sanitizeUrl(url)}`);
    // Cache typed, reusable fields once. Avoid retaining raw images/search payloads too.
    const data = await axiosGet<T>(url, config, 0);
    if (!data) {
      throw new TmdbError(`Not found data ${sanitizeUrl(url)}`);
    }
    return data;
  }
}

export const tmdb = new TMDBService(Provider.TMDB);
