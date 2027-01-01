import { ContentType } from "@stremio-addon/sdk";
import axios, { AxiosRequestConfig } from "axios";
import { metrics } from "../utils/analytic/prometheus.js";
import { axiosGet } from "../utils/axios.js";
import { cache } from "../utils/cache.js";
import { ENV } from "../utils/env.js";
import { handleError, TvdbError } from "../utils/error.js";
import { safeParseYear } from "../utils/format.js";
import { CountryCode, iso639FromCountryCode } from "../utils/language.js";
import { BaseMeta, ContentDetail } from "./meta.js";
import { Provider } from "./provider.js";

interface TvdbAlias {
  language: string;
  name: string;
}

interface TvdbMovieResult {
  data: {
    id: number;
    name: string;
    aliases?: TvdbAlias[];
    image: string;
    year: string;
  };
}

interface TvdbSeriesTranslationResult {
  data?: {
    id: number;
    name?: string;
    year: string;
    lang: string;
    alias: string[];
    overview: string;
  };
}

interface TvdbSeriesResult {
  data: {
    id: number;
    name: string;
    aliases?: TvdbAlias[];
    firstAired: string;
    image: string;
    year: string;
    overview: string;
  };
}

const NUMERIC_ID_REGEX = /^\d+$/;

class TVDBService extends BaseMeta {
  private apiKey: string = ENV.TVDB_API_KEY;
  private baseUrl: string = "https://api4.thetvdb.com/v4";
  private authPromise: Promise<string> | null = null;

  private extractEnglishTitle(
    aliases: TvdbAlias[] | undefined,
    fallbackName: string,
  ): string {
    const isoLanguage = iso639FromCountryCode(CountryCode.en);
    return (
      aliases?.find((alias) => alias.language === isoLanguage)?.name ||
      fallbackName
    );
  }

  async getDetailTvdb(
    tvdbId: string,
    type: ContentType,
  ): Promise<ContentDetail | null> {
    if (!this.apiKey || !NUMERIC_ID_REGEX.test(tvdbId)) return null;
    return type === "series"
      ? await this.getSeriesDetail(tvdbId)
      : await this.getMovieDetail(tvdbId);
  }

  async getMovieDetail(tvdbId: string): Promise<ContentDetail | null> {
    if (!this.apiKey || !NUMERIC_ID_REGEX.test(tvdbId)) return null;
    try {
      const movie = await this._getRequest<TvdbMovieResult>(
        `/movies/${encodeURIComponent(tvdbId)}`,
      );
      if (!movie?.data) return null;
      const year = safeParseYear(movie.data.year);
      const engTitle = this.extractEnglishTitle(
        movie.data.aliases,
        movie.data.name,
      );
      this.logger.log(`Get | ${engTitle} ${year}`);
      return {
        title: engTitle,
        year,
        type: "movie",
        tvdbId: movie.data.id,
        id: movie.data.id.toString(),
      };
    } catch (error) {
      handleError(error, this.logger, `Get movie details (${tvdbId})`);
      return null;
    }
  }

  async getSeriesDetail(id: string): Promise<ContentDetail | null> {
    if (!this.apiKey || !NUMERIC_ID_REGEX.test(id)) return null;
    try {
      const encodedId = encodeURIComponent(id);
      const [seriesRes, transRes] = await Promise.allSettled([
        this._getRequest<TvdbSeriesResult>(`/series/${encodedId}`),
        this._getRequest<TvdbSeriesTranslationResult>(
          `/series/${encodedId}/translations/eng`,
        ),
      ]);
      const series = seriesRes.status === "fulfilled" ? seriesRes.value : null;
      if (!series?.data) return null;

      const seriesEng = transRes.status === "fulfilled" ? transRes.value : null;
      const year = safeParseYear(series.data.year);
      const engTitle = this.extractEnglishTitle(
        series.data.aliases,
        series.data.name,
      );
      const altTitle = seriesEng?.data?.name;
      this.logger.log(`Get | ${engTitle} ${year}`);
      if (altTitle) {
        this.logger.log(`Get alternative title | ${altTitle} ${year}`);
      }
      const detail: ContentDetail = {
        title: engTitle,
        overview: series.data.overview,
        year,
        type: "series",
        tvdbId: series.data.id,
        id: series.data.id.toString(),
      };
      if (altTitle) detail.altTitle = altTitle;
      return detail;
    } catch (error) {
      handleError(error, this.logger, `Get series details (${id})`);
      return null;
    }
  }

  private async _getRequest<T>(
    endpoint: string,
    params: Record<string, any> = {},
  ): Promise<T | null> {
    const token = await this._authenticate();
    const config: AxiosRequestConfig = {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      params,
    };
    const url = `${this.baseUrl}${endpoint}`;
    this.logger.log(`GET | ${url}`);
    return await axiosGet<T>(url, config);
  }

  private async _authenticate(): Promise<string> {
    if (!this.apiKey) {
      throw new TvdbError("TVDB API key is not configured");
    }
    const tvdbTokenKey = "token:tvdb";
    const cacheToken: string | null = cache.get(tvdbTokenKey);
    if (cacheToken) return cacheToken;

    if (!this.authPromise) {
      this.authPromise = (async () => {
        try {
          const response = await axios.post(
            `${this.baseUrl}/login`,
            { apikey: this.apiKey },
            { timeout: 10000 },
          );
          const token: string | undefined = response?.data?.data?.token;
          if (!token) {
            throw new TvdbError("Missing TVDB token in auth response");
          }
          metrics.upstream?.inc({
            service: "tvdb",
            operation: "login",
            outcome: "ok",
          });
          cache.set(tvdbTokenKey, token, 28 * 24 * 60 * 60 * 1000);
          return token;
        } catch (error) {
          metrics.upstream?.inc({
            service: "tvdb",
            operation: "login",
            outcome: "failed",
          });
          if (error instanceof TvdbError) throw error;
          handleError(error, this.logger, "Auth failed");
          throw new TvdbError("TVDB Authentication failed");
        } finally {
          this.authPromise = null;
        }
      })();
    }
    return this.authPromise;
  }
}

export const tvdb = new TVDBService(Provider.TVDB);
