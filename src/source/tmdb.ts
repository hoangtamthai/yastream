import { ContentType } from "@stremio-addon/sdk";
import { AxiosRequestConfig } from "axios";
import { axiosGet } from "../utils/axios.js";
import { TMDB_HOST } from "../utils/constant.js";
import { ENV } from "../utils/env.js";
import { handleError, TmdbError } from "../utils/error.js";
import { extractTitle, safeParseYear } from "../utils/format.js";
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
  imdb_id?: string;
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
  iso_639_1: string;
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
  imdb_id?: string;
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

class TMDBService extends BaseMeta {
  private apiKey: string = ENV.TMDB_API_KEY;
  private baseUrl: string = `https://${TMDB_HOST}/3`;
  private imageUrl: string = "https://image.tmdb.org";

  private buildPosterUrl(path?: string | null, size = "w500"): string {
    return path ? `${this.imageUrl}/t/p/${size}${path}` : "";
  }

  private mapTmdbRecord(
    record: TmdbMovieImagesExternalId | TmdbTvImagesExternalId,
    type: "movie" | "series",
    imdbIdOverride?: string,
  ): ContentDetail {
    const isSeries = type === "series";
    const title = isSeries
      ? (record as TmdbTvResult).name
      : (record as TmdbMovieResult).title;
    const dateStr = isSeries
      ? (record as TmdbTvResult).first_air_date
      : (record as TmdbMovieResult).release_date;

    const content: ContentDetail = {
      id: imdbIdOverride ?? record.id.toString(),
      title,
      overview: record.overview,
      thumbnail: this.buildPosterUrl(record.poster_path),
      year: safeParseYear(dateStr),
      type,
      tmdbId: record.id,
    };

    const resolvedImdbId =
      imdbIdOverride ?? record.external_ids?.imdb_id ?? record.imdb_id;
    if (resolvedImdbId) content.imdbId = resolvedImdbId;
    if (record.external_ids?.tvdb_id) {
      content.tvdbId = record.external_ids.tvdb_id;
    }

    const { logo, background } = this.extractLogoAndBackground(record.images);
    if (logo) content.logo = logo;
    if (background) {
      content.background = background;
    } else if (record.backdrop_path) {
      content.background = this.buildPosterUrl(record.backdrop_path);
    }

    return content;
  }

  // Search
  async searchDetail(
    search: string,
    type: ContentType,
    year?: number,
  ): Promise<ContentDetail | null> {
    const extracted = extractTitle(search);
    const season = extracted.season || 1;
    const query = extracted.title;
    const searchYear = season === 1 ? extracted.year || year : undefined;
    return this.searchTypedDetail(
      query,
      type === "series" ? "series" : "movie",
      searchYear,
    );
  }

  private async searchTypedDetail(
    title: string,
    type: "movie" | "series",
    year?: number,
  ): Promise<ContentDetail | null> {
    try {
      const endpoint = type === "series" ? "/search/tv" : "/search/movie";
      const matchFromSearch = async (searchYear?: number) => {
        const params: Record<string, any> = searchYear
          ? { query: title, year: searchYear }
          : { query: title };
        const response = await this._getRequest<
          TmdbSearchResponse<TmdbMovieResult | TmdbTvResult>
        >(endpoint, params);
        const candidates = (response.results ?? []).map((item) =>
          this.mapTmdbRecord(item, type),
        );
        if (candidates.length === 0) return null;
        try {
          const [matched] = matchTitle<ContentDetail>(candidates, title, year);
          return matched ?? null;
        } catch {
          return null;
        }
      };

      let matched = await matchFromSearch(year);
      if (!matched && year !== undefined) {
        // Retry once without strict year filter for ±1 year mismatches
        matched = await matchFromSearch(undefined);
      }
      if (!matched) return null;

      this.logger.log(
        `Found | ${matched.title} ${matched.year} ${matched.imdbId || ""}`,
      );
      return await this.getDetailTmdb(matched.id, type);
    } catch (error) {
      handleError(error, this.logger, `Search ${type}`);
      return null;
    }
  }

  // Find IMDB
  async findDetailImdb(
    imdbId: string,
    type: ContentType,
  ): Promise<ContentDetail | null> {
    if (!IMDB_ID_REGEX.test(imdbId)) return null;
    const resolvedType = type === "series" ? "series" : "movie";
    try {
      const response: TmdbFindResponse = await this._getRequest(
        `/find/${encodeURIComponent(imdbId)}`,
        { external_source: "imdb_id" },
      );
      const record =
        resolvedType === "series"
          ? response.tv_results?.[0]
          : response.movie_results?.[0];
      if (!record) return null;
      return this.mapTmdbRecord(record, resolvedType, imdbId);
    } catch (error) {
      handleError(error, this.logger, `Find ${resolvedType}`);
      return null;
    }
  }

  // Get TMDB
  async getDetailTmdb(
    tmdbId: string,
    type: ContentType,
  ): Promise<ContentDetail | null> {
    if (!NUMERIC_ID_REGEX.test(tmdbId)) return null;
    const resolvedType = type === "series" ? "series" : "movie";
    this.logger.debug(`ID ${tmdbId}`);
    try {
      const path =
        resolvedType === "series"
          ? `/tv/${encodeURIComponent(tmdbId)}`
          : `/movie/${encodeURIComponent(tmdbId)}`;
      const record = await this._getRequest<
        TmdbMovieImagesExternalId | TmdbTvImagesExternalId
      >(`${path}?append_to_response=images,external_ids`);
      if (!record) return null;
      return this.mapTmdbRecord(record, resolvedType);
    } catch (error) {
      handleError(error, this.logger, `Get ${resolvedType} details error`);
      return null;
    }
  }

  extractLogoAndBackground(images?: TmdbTvImages) {
    if (!images) return { logo: "", background: "" };
    const logos = images.logos ?? [];
    const backdrops = images.backdrops ?? [];
    const logoPath =
      logos.find((logo) => logo.iso_639_1 === "en")?.file_path ||
      logos[0]?.file_path ||
      "";
    const backdropPath =
      backdrops.find((b) => b.iso_639_1 === "en")?.file_path ||
      backdrops[0]?.file_path ||
      "";

    return {
      logo: this.buildPosterUrl(logoPath, "w500"),
      background: this.buildPosterUrl(backdropPath, "original"),
    };
  }

  // Request with auth
  private async _getRequest<T>(
    endpoint: string,
    params: Record<string, any> = {},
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
    const data = await axiosGet<T>(url, config);
    if (!data) {
      throw new TmdbError(`Not found data ${sanitizeUrl(url)}`);
    }
    return data;
  }
}

export const tmdb = new TMDBService(Provider.TMDB);
