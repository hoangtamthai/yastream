import { UserConfig } from "../lib/manifest.js";
import { isSafePublicUrl } from "./url-validation.js";

function buildMediaflowproxyUrl(
  path: string,
  url: string,
  config: UserConfig,
): string {
  const baseUrl = config.mfpUrl.trim();
  if (!baseUrl || !url || !isSafePublicUrl(baseUrl)) return url;
  try {
    const proxyUrl = new URL(baseUrl);
    const cleanBasePath = proxyUrl.pathname.replace(/\/+$/, "");
    proxyUrl.pathname = `${cleanBasePath}${path}`;
    proxyUrl.search = "";
    proxyUrl.searchParams.set("d", url);
    if (config.mfpPass) {
      proxyUrl.searchParams.set("api_password", config.mfpPass);
    }
    return proxyUrl.toString();
  } catch {
    return url;
  }
}

export function getMediaflowproxyM3u8Url(url: string, config: UserConfig) {
  return buildMediaflowproxyUrl("/proxy/hls/manifest.m3u8", url, config);
}

export function getMediaflowproxyTranscodeUrl(url: string, config: UserConfig) {
  return buildMediaflowproxyUrl("/proxy/transcode/playlist.m3u8", url, config);
}
