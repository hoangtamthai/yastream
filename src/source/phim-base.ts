import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  Stream,
} from "@stremio-addon/sdk";
import { Prefix, UserConfig } from "../lib/manifest.js";
import { axiosGet } from "../utils/axios.js";
import { matchTitle, Search } from "../utils/fuse.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider } from "./provider.js";

export interface PhimMovie {
  name: string;
  origin_name: string;
  slug: string;
  poster_url: string;
  year: number;
}

export interface PhimEpisodeItem {
  name: string;
  slug: string;
  link_m3u8: string;
}

export interface PhimServer {
  server_data: PhimEpisodeItem[];
}

interface PhimSearchResponse {
  data?: {
    items?: PhimMovie[];
  };
}

/**
 * Shared base class for Vietnamese PhimAPI-compatible stream-only providers (KKPhim, OPhim).
 */
export abstract class PhimBaseProvider extends BaseProvider {
  readonly supportedPrefix: Prefix[] = [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.KISSKH,
  ];

  async searchCatalog(
    _args: CatalogHandlerArgs,
    _config: UserConfig,
  ): Promise<MetaPreview[]> {
    return [];
  }

  async getCatalog(
    _args: CatalogHandlerArgs,
    _config: UserConfig,
  ): Promise<MetaPreview[]> {
    return [];
  }

  async getMeta(
    _content: ContentDetail,
    _type: ContentType,
  ): Promise<MetaDetail | null> {
    return null;
  }

  protected async searchMatchedSlug(
    title: string,
    year?: number,
    season?: number,
  ): Promise<string | null> {
    const params = new URLSearchParams({ keyword: title });
    if (year && Number.isFinite(year)) {
      params.set("year", year.toString());
    }
    const searchUrl = `${this.baseUrl}/v1/api/tim-kiem?${params.toString()}`;
    this.logger.log(`GET search | ${searchUrl}`);
    const data = await axiosGet<PhimSearchResponse>(searchUrl);
    const rawItems = data?.data?.items;
    if (!rawItems || rawItems.length === 0) return null;

    const filtered = year
      ? rawItems.filter((item) => Number(item.year) === year)
      : rawItems;
    const pool = filtered.length > 0 ? filtered : rawItems;
    const searchItems: Array<PhimMovie & Search> = pool.map((item) => ({
      ...item,
      title: item.origin_name || item.name,
    }));
    const [detail] = matchTitle(searchItems, title, year, season);
    return detail?.slug ?? null;
  }

  /**
   * Match an episode item by exact episode number (avoids "1" matching "10", "11", "21").
   */
  protected findEpisodeItem(
    server: PhimServer | undefined,
    type: ContentType,
    episode?: number,
  ): PhimEpisodeItem | undefined {
    const items = server?.server_data;
    if (!items || items.length === 0) return undefined;
    if (type === "movie") return items[0];

    const target = episode ?? 1;
    const exactMatch = items.find((item) => {
      const nums = item.name.match(/\d+/g);
      return nums ? nums.some((n) => parseInt(n, 10) === target) : false;
    });
    return exactMatch ?? items[target - 1];
  }
}
