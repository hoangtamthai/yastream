import axios from "axios";
import { metrics } from "../../utils/analytic/prometheus.js";
import {
  createSemaphore,
  createSingleflight,
} from "../../utils/concurrency.js";
import { hashSHA256 } from "../../utils/crypto.js";
import {
  headerKey,
  Playlist,
  sanitizeRequestHeaders,
} from "../../utils/info.js";
import {
  assertSafeMediaRedirect,
  isSafePublicUrl,
} from "../../utils/url-validation.js";

const checks = createSemaphore(4, 32);
const once = createSingleflight();

// The DB currently has no header column. Accept headers from callers that
// know them and keep every validation scoped to that exact representation.
export async function validateLink(
  url: string,
  raw?: Record<string, string>,
): Promise<Playlist | null> {
  if (!isSafePublicUrl(url)) return null;
  const headers = sanitizeRequestHeaders(raw);
  const signature = headerKey(headers);
  const run = async () => {
    const timeout = 3000;
    const signal = AbortSignal.timeout(timeout);
    try {
      return await checks(async () => {
        const hls = new URL(url).pathname.toLowerCase().endsWith(".m3u8");
        const response = await axios.get(url, {
          headers: { ...headers, ...(hls ? {} : { Range: "bytes=0-4095" }) },
          responseType: "arraybuffer",
          timeout,
          signal,
          maxContentLength: hls ? 512 * 1024 : 4096,
          maxRedirects: 2,
          beforeRedirect(options) {
            assertSafeMediaRedirect(url, headers, options["href"]);
          },
        });
        const bytes = Buffer.from(response.data);
        if (!bytes.length) return null;
        const playlist = hls ? bytes.toString("utf8").trimStart() : null;
        if (playlist !== null) {
          if (
            !/^#EXTM3U\s/.test(playlist) ||
            !/^#EXT(?:INF|-X-STREAM-INF):/m.test(playlist) ||
            !playlist
              .split(/\r?\n/)
              .some((line) => line.trim() && !line.trim().startsWith("#"))
          )
            return null;
        } else {
          const type = String(response.headers["content-type"] ?? "");
          if (
            !/^video\//i.test(type) ||
            response.status !== 206 ||
            !/^bytes 0-\d+\/\d+$/.test(
              String(response.headers["content-range"]),
            )
          )
            return null;
        }
        metrics.upstream?.inc({
          service: "media",
          operation: "validate",
          outcome: "ok",
        });
        return {
          fetchedUrl: response.request?.res?.responseUrl ?? url,
          headerKey: signature,
          playlist,
        };
      }, signal);
    } catch {
      metrics.upstream?.inc({
        service: "media",
        operation: "validate",
        outcome: "failed",
      });
      return null;
    }
  };
  return once(`${hashSHA256(url)}:${signature}`, run);
}
