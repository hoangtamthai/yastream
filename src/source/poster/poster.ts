import { ContentType } from "@stremio-addon/sdk";
import { Prefix, UserConfig } from "../../lib/manifest.js";
import { axiosHead } from "../../utils/axios.js";
import { ENV } from "../../utils/env.js";

export interface PosterParam {
  prefix: Prefix;
  id: string;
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

function buildPosterUrl(
  provider: UserConfig["poster"],
  { prefix, id, type }: PosterParam,
): string | null {
  if (provider === "rpdb") {
    const key = ENV.RPDB_API_KEY;
    if (!key) return null;
    const baseUrl = "https://api.ratingposterdb.com";
    const typeParam = type === "movie" ? "movie-" : "series-";
    return prefix === Prefix.IMDB
      ? `${baseUrl}/${key}/imdb/poster-default/${id}.jpg?fallback=true`
      : `${baseUrl}/${key}/${prefix}/poster-default/${typeParam}${id}.jpg?fallback=true`;
  }

  const cfg = RATINGS_POSTER_CONFIG[provider];
  if (!cfg || !ENV.TMDB_KEY) return null;
  const typeParam = type === "movie" ? "movie" : "tv";
  const path =
    prefix === Prefix.IMDB
      ? `/poster/${id}.jpg`
      : `/poster/${prefix}:${typeParam}:${id}.jpg`;
  return `${cfg.baseUrl}${path}?tmdbKey=${encodeURIComponent(ENV.TMDB_KEY)}&${cfg.style}`;
}

export async function getPosterUrl(
  param: PosterParam,
  config: UserConfig,
): Promise<string> {
  const url = buildPosterUrl(config.poster, param);
  if (!url) return param.fallbackUrl;
  if (await axiosHead(url)) return url;
  return param.fallbackUrl;
}
