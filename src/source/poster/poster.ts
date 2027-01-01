import { ContentType } from "@stremio-addon/sdk";
import { Prefix, UserConfig } from "../../lib/manifest.js";
import { cache, TTL_MS } from "../../utils/cache.js";
import { hashSHA256 } from "../../utils/crypto.js";
import { axiosHead } from "../../utils/axios.js";
import { ENV } from "../../utils/env.js";
import { isSafePublicUrl } from "../../utils/url-validation.js";

export interface PosterParam {
  prefix: Prefix;
  id: string;
  imdbId?: string | undefined;
  tmdbId?: string | undefined;
  type: ContentType;
  fallbackUrl: string;
}

const RATINGS_POSTER_CONFIG: Record<
  "erdb" | "xrdb",
  { baseUrl: string; style: string }
> = {
  erdb: {
    baseUrl: "https://easyratingsdb.com",
    style:
      "ratingStyle=glass&lang=en-US&posterAnimeImageText=default&posterRatings=imdb,tmdb,mdblist,tomatoes,anilist&posterStreamBadges=off&imageText=default&posterRatingsLayout=bottom",
  },
  xrdb: {
    baseUrl: "https://xrdb.ibbylabs.dev",
    style:
      "ratingStyle=glass&lang=en&posterRatings=imdb,tmdb,mdblist,tomatoes,anilist&posterStreamBadges=off&imageText=clean&posterRatingsLayout=bottom",
  },
};

const MAX_CUSTOM_POSTER_TEMPLATE_LENGTH = 2048;

function buildCustomPosterUrl(
  template: string,
  param: PosterParam,
): string | null {
  const trimmed = template.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_POSTER_TEMPLATE_LENGTH) {
    return null;
  }

  const placeholders: Record<string, string | undefined> = {
    id: param.id,
    imdbId:
      param.imdbId ?? (param.prefix === Prefix.IMDB ? param.id : undefined),
    tmdbId:
      param.tmdbId ?? (param.prefix === Prefix.TMDB ? param.id : undefined),
    type: param.type,
    tmdbType: param.type === "movie" ? "movie" : "tv",
    prefix: param.prefix === Prefix.IMDB ? "imdb" : param.prefix,
  };

  let missing = false;
  const expanded = trimmed.replace(
    /\{(id|imdbId|tmdbId|type|tmdbType|prefix)\}/g,
    (_, key: string) => {
      const value = placeholders[key];
      if (!value) {
        missing = true;
        return "";
      }
      return encodeURIComponent(value);
    },
  );
  if (missing || !isSafePublicUrl(expanded)) {
    return null;
  }
  return expanded;
}

export function buildPosterUrl(
  config: Pick<UserConfig, "poster" | "posterUrl">,
  param: PosterParam,
): string | null {
  const { poster, posterUrl } = config;
  const { prefix, id, type } = param;

  if (poster === "custom") {
    return buildCustomPosterUrl(posterUrl, param);
  }

  const encodedId = encodeURIComponent(id);

  if (poster === "rpdb") {
    const key = ENV.RPDB_API_KEY;
    if (!key) return null;
    const baseUrl = "https://api.ratingposterdb.com";
    const typeParam = type === "movie" ? "movie-" : "series-";
    return prefix === Prefix.IMDB
      ? `${baseUrl}/${encodeURIComponent(key)}/imdb/poster-default/${encodedId}.jpg?fallback=true`
      : `${baseUrl}/${encodeURIComponent(key)}/${prefix}/poster-default/${typeParam}${encodedId}.jpg?fallback=true`;
  }

  if (!Object.hasOwn(RATINGS_POSTER_CONFIG, poster)) {
    return null;
  }
  const cfg = RATINGS_POSTER_CONFIG[poster];
  if (!cfg || !ENV.TMDB_KEY) return null;
  const typeParam = type === "movie" ? "movie" : "tv";
  const path =
    prefix === Prefix.IMDB
      ? `/poster/${encodedId}.jpg`
      : `/poster/${prefix}:${typeParam}:${encodedId}.jpg`;
  return `${cfg.baseUrl}${path}?tmdbKey=${encodeURIComponent(ENV.TMDB_KEY)}&${cfg.style}`;
}

export function verifiedPoster(
  param: PosterParam,
  config: Pick<UserConfig, "poster" | "posterUrl">,
) {
  const url = buildPosterUrl(config, param);
  return url && cache.get(`poster:${hashSHA256(url)}`)
    ? url
    : param.fallbackUrl;
}

export async function getPosterUrl(
  param: PosterParam,
  config: Pick<UserConfig, "poster" | "posterUrl">,
): Promise<string> {
  const url = buildPosterUrl(config, param);
  if (!url) return param.fallbackUrl;
  const exists =
    config.poster === "custom"
      ? await axiosHead(url, {
          maxRedirects: 3,
          beforeRedirect: (options) => {
            const href = options["href"];
            if (typeof href !== "string" || !isSafePublicUrl(href)) {
              throw new Error("Blocked redirect to unsafe poster URL");
            }
          },
        })
      : await axiosHead(url);
  if (exists) cache.set(`poster:${hashSHA256(url)}`, true, TTL_MS.provider);
  return exists ? url : param.fallbackUrl;
}
