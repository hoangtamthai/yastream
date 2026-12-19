import { TMDB_HOST } from "../constant.js";
import { ENV } from "../env.js";
import { matchesHost } from "../url-validation.js";

function getNormalizedProxyBase(): string | null {
  const raw = ENV.PROXY_URL.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!parsed.port && ENV.PROXY_PORT) {
      parsed.port = String(ENV.PROXY_PORT);
    }
    return parsed.origin;
  } catch {
    return `${raw.replace(/\/+$/, "")}:${ENV.PROXY_PORT}`;
  }
}

export function getProxyUrl(url: string) {
  const proxyBase = getNormalizedProxyBase();
  if (!proxyBase) return url;
  const isTmdb = matchesHost(url, TMDB_HOST);
  const needProxy = isTmdb ? ENV.PROXY_TMDB : ENV.PROXY_KISSKH_SUBTITLE;
  if (!needProxy) return url;

  return `${proxyBase}/${url}`;
}
