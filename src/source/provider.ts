import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  Stream,
  Subtitle,
} from "@stremio-addon/sdk";
import type { Prefix, UserConfig } from "../lib/manifest.js";
import { ENV } from "../utils/env.js";
import { Logger } from "../utils/logger.js";
import type { ContentDetail } from "./meta.js";

export enum Provider {
  KISSKH = "kisskh",
  IDRAMA = "idrama",
  KKPHIM = "kkphim",
  ONETOUCHTV = "onetouchtv",
  ASIANTV = "asiantv",
  KISSBAE = "kissbae",
  ANIKOTO = "anikoto",
  MKVDRAMA = "mkvdrama",
  TMDB = "tmdb",
  TVDB = "tvdb",
}

export type DeferCatalog = (enrich: () => Promise<MetaPreview[]>) => void;

export abstract class BaseProvider {
  abstract baseUrl: string;
  protected headers: Record<string, string> = {
    "User-Agent": ENV.USER_AGENT,
    Accept: "application/json",
    "Accept-Language": "en-US,en;q=0.5",
    "Accept-Encoding": "gzip, deflate, br, zstd",
    Connection: "keep-alive",
    "Upgrade-Insecure-Requests": "1",
  };
  protected logger: Logger;
  readonly displayName: string;
  name: Provider;
  abstract supportedPrefix: Prefix[];
  nsfwDefaultThumbnail =
    "https://images5.alphacoders.com/432/thumb-1920-432119.jpg";

  constructor(name: Provider) {
    this.name = name;
    this.logger = new Logger(name);
    this.displayName = `${ENV.DISPLAY_NAME}\n${name}`;
  }

  getKnownTmdbId?(id: string): string | undefined;

  abstract searchCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
    defer?: DeferCatalog,
  ): Promise<MetaPreview[]>;

  abstract getCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
    defer?: DeferCatalog,
  ): Promise<MetaPreview[]>;

  abstract getMeta(
    content: ContentDetail,
    type: ContentType,
  ): Promise<MetaDetail | null>;

  abstract getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]>;

  async getSubtitles(_content: ContentDetail): Promise<Subtitle[]> {
    return [];
  }

  /**
   * Resolve an image path relative to `this.baseUrl`, rejecting unsafe schemes.
   */
  public imageUrl(path: string): string {
    if (!path) return "";
    try {
      const parsed = new URL(path, this.baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "";
      }
      return parsed.toString();
    } catch {
      return "";
    }
  }

  /**
   * @param pageSize total items returned per page across all urls called
   * @param skip how many items to skip
   * @returns 1-based page number
   */
  getPage(pageSize: number, skip?: number): number {
    if (!skip || skip <= 0) return 1;
    return Math.floor(skip / Math.max(pageSize, 1)) + 1;
  }
}
