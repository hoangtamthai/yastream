import { PIXELDRAIN_HOST, PIXELDRAIN_ORIGIN } from "../../utils/constant.js";
import { cleanUrl } from "../../utils/format.js";
import { matchesHost } from "../../utils/url-validation.js";

export function filterPixeldrainUrls(urls: string[]) {
  return urls
    .filter((url) => matchesHost(url, PIXELDRAIN_HOST))
    .map((url) => cleanUrl(url));
}

const PIXELDRAIN_ID_RE = /^[a-zA-Z0-9_-]+$/;

export function getPixeldrainFileId(url: string): string | null {
  if (!matchesHost(url, PIXELDRAIN_HOST)) return null;
  try {
    const segments = new URL(url).pathname
      .replace(/\/+$/, "")
      .split("/")
      .filter(Boolean);
    const id =
      segments.length === 2 && segments[0] === "u"
        ? segments[1]
        : segments.length === 3 &&
            segments[0] === "api" &&
            segments[1] === "file"
          ? segments[2]
          : segments.at(-1);
    return id && PIXELDRAIN_ID_RE.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function getPixeldrainInfoUrl(url: string): string | null {
  const id = getPixeldrainFileId(url);
  if (!id) return null;
  return `${PIXELDRAIN_ORIGIN}/api/file/${encodeURIComponent(id)}/info`;
}

export function getPixeldrainDownloadUrl(url: string): string {
  // https://pixeldrain.com/u/wimmXq88 -> https://pixeldrain.com/api/file/wimmXq88
  const id = getPixeldrainFileId(url);
  if (!id) return url;
  return `${PIXELDRAIN_ORIGIN}/api/file/${encodeURIComponent(id)}`;
}
