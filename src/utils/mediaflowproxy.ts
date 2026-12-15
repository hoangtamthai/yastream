import { UserConfig } from "../lib/manifest.js";

function buildMediaflowproxyUrl(
  path: string,
  url: string,
  config: UserConfig,
): string {
  const baseUrl = config.mfpUrl;
  if (!baseUrl || !url) return url;
  const proxyUrl = new URL(path, baseUrl);
  proxyUrl.searchParams.set("d", url);
  if (config.mfpPass) {
    proxyUrl.searchParams.set("api_password", config.mfpPass);
  }
  return proxyUrl.toString();
}

export function getMediaflowproxyM3u8Url(url: string, config: UserConfig) {
  return buildMediaflowproxyUrl("/proxy/hls/manifest.m3u8", url, config);
}

export function getMediaflowproxyTranscodeUrl(url: string, config: UserConfig) {
  return buildMediaflowproxyUrl("/proxy/transcode/playlist.m3u8", url, config);
}
