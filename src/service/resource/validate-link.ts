import { Stream } from "@stremio-addon/sdk";
import axios from "axios";
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { getPixeldrainInfoUrl } from "../../source/hoster/pixeldrain.js";
import { metrics } from "../../utils/analytic/prometheus.js";
import { cache } from "../../utils/cache.js";
import {
  createSemaphore,
  createSingleflight,
} from "../../utils/concurrency.js";
import { hashSHA256 } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import { formatStreamInfo } from "../../utils/format.js";
import {
  checkWorkingStream,
  headerKey,
  Playlist,
  probeStreamInfo,
  sanitizeRequestHeaders,
  StreamInfo,
} from "../../utils/info.js";
import { markIncomplete } from "../../utils/operation.js";
import {
  assertSafeMediaRedirect,
  isSafePublicUrl,
  unwrapMediaflowUrl,
  urlExpiry,
} from "../../utils/url-validation.js";

export const CHECK_TIMEOUT_MS = 2000;
const CHECK_CACHE_TTL_MS = 2 * 60 * 1000;
const CACHED_PLAYLIST_MAX_CHARS = 64 * 1024;
const SMALL_MANIFEST_BYTES = 16 * 1024;
const MANIFEST_MAX_BYTES = 512 * 1024;
const RANGE_MAX_BYTES = 4096;
const INFO_MAX_BYTES = 64 * 1024;
const DEAD_HTTP_STATUSES = new Set([400, 401, 403, 404, 410, 451]);
const PIXELDRAIN_DEAD_HTTP_STATUSES = new Set([404, 410]);

const checkHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 12,
  timeout: 30_000,
});

const checkHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 12,
  timeout: 30_000,
});

const checks = createSemaphore(16, 128);
const once = createSingleflight();

export interface VerifiedStreamMeta {
  media?: Playlist;
  skipProbe?: boolean;
}

const verifiedStreams = new WeakMap<Stream, VerifiedStreamMeta>();

export function markStreamVerified<T extends Stream>(
  stream: T,
  meta: VerifiedStreamMeta = {},
): T {
  verifiedStreams.set(stream, meta);
  return stream;
}

function withStreamInfo(stream: Stream, info: StreamInfo): Stream {
  const infoText = formatStreamInfo(info);
  if (!infoText) return stream;

  const description = stream.description ?? "";
  let nextDescription: string;
  let firstLine = "";
  if (!description) {
    nextDescription = infoText;
  } else {
    const newlineIdx = description.indexOf("\n");
    if (newlineIdx === -1) {
      firstLine = description;
      nextDescription = `${description}\n${infoText}`;
    } else {
      firstLine = description.slice(0, newlineIdx);
      const rest = description.slice(newlineIdx + 1);
      nextDescription = `${firstLine}\n${infoText}\n${rest}`;
    }
  }

  let nextBehaviorHints = stream.behaviorHints;
  const filename = stream.behaviorHints?.filename;
  if (filename && firstLine && filename.startsWith(firstLine)) {
    nextBehaviorHints = {
      ...stream.behaviorHints,
      filename: `${firstLine}\n${infoText}${filename.slice(firstLine.length)}`,
    };
  }

  return {
    ...stream,
    description: nextDescription,
    ...(nextBehaviorHints ? { behaviorHints: nextBehaviorHints } : {}),
  };
}

export async function prepareWorkingStreams(
  streams: Stream[],
  includeInfo = false,
): Promise<Stream[]> {
  if (streams.length === 0) return [];
  const settled = await Promise.allSettled(
    streams.map(async (stream) => {
      if (!stream.url) return stream;
      const targetUrl = unwrapMediaflowUrl(stream.url);
      const headers = stream.behaviorHints?.proxyHeaders?.request;
      let meta = verifiedStreams.get(stream);
      if (!meta) {
        const checked = await checkLink(targetUrl, headers, {
          fullPlaylist: includeInfo,
        });
        if (checked.status !== "ok") {
          if (checked.status === "error") markIncomplete();
          return undefined;
        }
        meta = { media: checked.media };
        markStreamVerified(stream, meta);
      }
      if (includeInfo && !meta.skipProbe) {
        const info = await probeStreamInfo(targetUrl, headers, meta.media);
        if (info && checkWorkingStream(info)) {
          const enriched = withStreamInfo(stream, info);
          return markStreamVerified(enriched, { ...meta, skipProbe: true });
        }
      }
      return stream;
    }),
  );
  if (settled.some((result) => result.status === "rejected")) {
    markIncomplete();
  }
  return settled.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
}

export async function filterWorkingStreams(
  streams: Stream[],
): Promise<Stream[]> {
  return prepareWorkingStreams(streams, false);
}

export type LinkCheckResult =
  | { status: "ok"; media: Playlist }
  | { status: "dead"; reason: string }
  | { status: "error"; reason: string };

export type PixeldrainCheckResult =
  | { status: "ok"; canDownload: boolean }
  | { status: "dead"; reason: string }
  | { status: "error"; reason: string };

function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function isHtmlContentType(contentType: string): boolean {
  return /^text\/html\b/i.test(contentType);
}

export function isValidHlsPlaylist(text: string): boolean {
  const normalized = stripBom(text).trimStart();
  return (
    /^#EXTM3U(?:\s|$)/.test(normalized) &&
    /^#EXT(?:INF|-X-STREAM-INF):/m.test(normalized) &&
    normalized
      .split(/\r?\n/)
      .some((line) => line.trim() && !line.trim().startsWith("#"))
  );
}

export function isValidDashManifest(text: string): boolean {
  const normalized = stripBom(text).trimStart();
  return /<MPD(?:\s|>)/i.test(normalized);
}

function hasVideoMagic(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  // EBML (Matroska / MKV / WebM)
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return true;
  }
  // ISO BMFF (MP4 / MOV / M4V / 3GP)
  if (bytes.length >= 8) {
    const box = bytes.subarray(4, 8).toString("ascii");
    if (
      box === "ftyp" ||
      box === "moov" ||
      box === "mdat" ||
      box === "free" ||
      box === "wide" ||
      box === "skip"
    ) {
      return true;
    }
  }
  // FLV
  if (
    bytes[0] === 0x46 &&
    bytes[1] === 0x4c &&
    bytes[2] === 0x56 &&
    bytes[3] === 0x01
  ) {
    return true;
  }
  // AVI
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "AVI "
  ) {
    return true;
  }
  // Ogg
  if (bytes.subarray(0, 4).toString("ascii") === "OggS") {
    return true;
  }
  // MPEG-TS (sync byte 0x47 at packet boundaries)
  if (bytes.length >= 189 && bytes[0] === 0x47 && bytes[188] === 0x47) {
    return true;
  }
  return false;
}

function isMaxContentLengthError(error: unknown): boolean {
  return (
    axios.isAxiosError(error) &&
    error.code === "ERR_BAD_RESPONSE" &&
    /maxContentLength/i.test(error.message)
  );
}

function classifyMediaError(error: unknown): LinkCheckResult {
  if (error instanceof Error && error.message === "Invalid media redirect") {
    return { status: "dead", reason: "invalid_redirect" };
  }
  const status = axios.isAxiosError(error)
    ? error.response?.status
    : undefined;
  if (status !== undefined && DEAD_HTTP_STATUSES.has(status)) {
    return { status: "dead", reason: `http_${status}` };
  }
  if (status !== undefined) {
    return { status: "error", reason: `http_${status}` };
  }
  const code = axios.isAxiosError(error) ? error.code : undefined;
  return { status: "error", reason: code ?? "request_failed" };
}

function recordValidateMetric(outcome: "ok" | "dead" | "failed") {
  metrics.upstream?.inc({
    service: "media",
    operation: "validate",
    outcome,
  });
}

function cachePositiveCheck(key: string, url: string, media: Playlist) {
  const remaining = Math.min(CHECK_CACHE_TTL_MS, urlExpiry(url) - Date.now());
  if (remaining <= 0) return;
  const cachedMedia: Playlist =
    media.playlist && media.playlist.length > CACHED_PLAYLIST_MAX_CHARS
      ? { ...media, playlist: null }
      : media;
  cache.set(key, cachedMedia, remaining);
}

function isReadableStream(value: unknown): value is Readable {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Readable).on === "function" &&
    typeof (value as Readable).destroy === "function"
  );
}

async function readManifestBody(
  data: unknown,
  maxBytes: number,
  earlyCheck?: (text: string) => boolean,
): Promise<{ text: string; complete: boolean; exceeded: boolean }> {
  if (!isReadableStream(data)) {
    const bytes = Buffer.isBuffer(data)
      ? data
      : typeof data === "string"
        ? Buffer.from(data, "utf8")
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : ArrayBuffer.isView(data)
            ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
            : Buffer.alloc(0);
    return {
      text: bytes.toString("utf8"),
      complete: true,
      exceeded: bytes.length > maxBytes,
    };
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: {
      text: string;
      complete: boolean;
      exceeded: boolean;
    }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    data.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        data.destroy();
        finish({ text: "", complete: false, exceeded: true });
        return;
      }
      chunks.push(buf);
      if (earlyCheck) {
        const text = Buffer.concat(chunks).toString("utf8");
        if (earlyCheck(text)) {
          data.destroy();
          finish({ text, complete: false, exceeded: false });
        }
      }
    });

    data.on("end", () => {
      finish({
        text: Buffer.concat(chunks).toString("utf8"),
        complete: true,
        exceeded: false,
      });
    });

    data.on("close", () => {
      finish({
        text: Buffer.concat(chunks).toString("utf8"),
        complete: false,
        exceeded: false,
      });
    });

    data.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

// The DB currently has no header column. Accept headers from callers that
// know them and keep every validation scoped to that exact representation.
export async function checkLink(
  url: string,
  raw?: Record<string, string>,
  options?: { fullPlaylist?: boolean },
): Promise<LinkCheckResult> {
  if (!isSafePublicUrl(url)) {
    return { status: "dead", reason: "unsafe_url" };
  }
  if (urlExpiry(url) <= Date.now()) {
    return { status: "dead", reason: "expired" };
  }
  const headers = sanitizeRequestHeaders(raw);
  const signature = headerKey(headers);
  const fullPlaylist = Boolean(options?.fullPlaylist);
  const cacheKey = `validate:${hashSHA256(url)}:${signature}`;
  const isM3u8 = new URL(url).pathname.toLowerCase().endsWith(".m3u8");
  const cached = cache.get<Playlist>(cacheKey);
  if (cached && (!fullPlaylist || cached.playlist !== null || !isM3u8)) {
    return { status: "ok", media: cached };
  }

  const requestHeaders: Record<string, string> = {
    "User-Agent": ENV.USER_AGENT,
    ...headers,
  };

  const run = async (): Promise<LinkCheckResult> => {
    const innerCached = cache.get<Playlist>(cacheKey);
    if (
      innerCached &&
      (!fullPlaylist || innerCached.playlist !== null || !isM3u8)
    ) {
      return { status: "ok", media: innerCached };
    }

    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const beforeRedirect = (options: Record<string, unknown>) => {
      assertSafeMediaRedirect(url, headers, options["href"]);
    };

    try {
      const result = await checks(async (): Promise<LinkCheckResult> => {
        const pathname = new URL(url).pathname.toLowerCase();
        const isHls = pathname.endsWith(".m3u8");
        const isDash = pathname.endsWith(".mpd");

        const fetchManifest = async (
          kind: "hls" | "dash",
        ): Promise<LinkCheckResult> => {
          const useStream = !fullPlaylist;
          const response = await axios.get(url, {
            headers: requestHeaders,
            httpAgent: checkHttpAgent,
            httpsAgent: checkHttpsAgent,
            responseType: useStream ? "stream" : "arraybuffer",
            timeout: CHECK_TIMEOUT_MS,
            signal,
            maxContentLength: MANIFEST_MAX_BYTES,
            maxRedirects: 2,
            beforeRedirect,
          });
          if (!response.data) {
            return { status: "dead", reason: "empty_body" };
          }
          const contentType = String(
            response.headers?.["content-type"] ?? "",
          ).toLowerCase();
          if (isHtmlContentType(contentType)) {
            if (isReadableStream(response.data)) response.data.destroy();
            return { status: "dead", reason: "html_response" };
          }
          const contentLength = Number(response.headers?.["content-length"]);
          const allowEarlyStop =
            useStream &&
            (!Number.isFinite(contentLength) ||
              contentLength > SMALL_MANIFEST_BYTES);
          const body = await readManifestBody(
            response.data,
            MANIFEST_MAX_BYTES,
            allowEarlyStop
              ? kind === "hls"
                ? isValidHlsPlaylist
                : isValidDashManifest
              : undefined,
          );
          if (body.exceeded) {
            return { status: "error", reason: "manifest_too_large" };
          }
          const text = stripBom(body.text).trimStart();
          if (!text.length) {
            return { status: "dead", reason: "empty_body" };
          }
          if (kind === "hls") {
            if (!isValidHlsPlaylist(text)) {
              return { status: "dead", reason: "invalid_hls" };
            }
            return {
              status: "ok",
              media: {
                fetchedUrl: response.request?.res?.responseUrl ?? url,
                headerKey: signature,
                playlist: body.complete ? text : null,
              },
            };
          }
          if (!isValidDashManifest(text)) {
            return { status: "dead", reason: "invalid_dash" };
          }
          return {
            status: "ok",
            media: {
              fetchedUrl: response.request?.res?.responseUrl ?? url,
              headerKey: signature,
              playlist: null,
            },
          };
        };

        if (isHls) return fetchManifest("hls");
        if (isDash) return fetchManifest("dash");

        try {
          const response = await axios.get(url, {
            headers: { ...requestHeaders, Range: "bytes=0-4095" },
            httpAgent: checkHttpAgent,
            httpsAgent: checkHttpsAgent,
            responseType: "arraybuffer",
            timeout: CHECK_TIMEOUT_MS,
            signal,
            maxContentLength: RANGE_MAX_BYTES,
            maxRedirects: 2,
            beforeRedirect,
          });
          if (!response.data) {
            return { status: "dead", reason: "empty_body" };
          }
          const bytes = Buffer.from(response.data);
          if (!bytes.length) {
            return { status: "dead", reason: "empty_body" };
          }
          const contentType = String(
            response.headers?.["content-type"] ?? "",
          ).toLowerCase();
          const fetchedUrl = response.request?.res?.responseUrl ?? url;

          if (isHtmlContentType(contentType)) {
            return { status: "dead", reason: "html_response" };
          }

          // Extensionless HLS playlist (e.g. proxy URLs serving m3u8)
          const textPrefix = stripBom(
            bytes.subarray(0, 64).toString("utf8"),
          ).trimStart();
          if (
            /mpegurl/i.test(contentType) ||
            /^#EXTM3U(?:\s|$)/.test(textPrefix)
          ) {
            const fullText = stripBom(bytes.toString("utf8")).trimStart();
            if (isValidHlsPlaylist(fullText)) {
              return {
                status: "ok",
                media: {
                  fetchedUrl,
                  headerKey: signature,
                  playlist: response.status === 206 ? null : fullText,
                },
              };
            }
            return { status: "dead", reason: "invalid_hls" };
          }

          // Extensionless DASH manifest
          if (
            /dash\+xml/i.test(contentType) ||
            /^<\?xml\b|^<MPD(?:\s|>)/i.test(textPrefix)
          ) {
            const fullText = stripBom(bytes.toString("utf8")).trimStart();
            if (isValidDashManifest(fullText)) {
              return {
                status: "ok",
                media: {
                  fetchedUrl,
                  headerKey: signature,
                  playlist: null,
                },
              };
            }
            return { status: "dead", reason: "invalid_dash" };
          }

          const contentRange = String(
            response.headers?.["content-range"] ?? "",
          );
          const validRange =
            response.status === 206 &&
            /^bytes 0-\d+\/(?:\d+|\*)$/.test(contentRange);
          if (!validRange) {
            return { status: "dead", reason: "invalid_media_response" };
          }
          if (/^video\//i.test(contentType)) {
            return {
              status: "ok",
              media: {
                fetchedUrl,
                headerKey: signature,
                playlist: null,
              },
            };
          }
          if (
            (!contentType ||
              /^(?:application|binary)\/octet-stream\b/i.test(contentType)) &&
            hasVideoMagic(bytes)
          ) {
            return {
              status: "ok",
              media: {
                fetchedUrl,
                headerKey: signature,
                playlist: null,
              },
            };
          }
          return { status: "dead", reason: "invalid_content_type" };
        } catch (error) {
          // Server ignored Range and returned >4KB (e.g. non-ranged MP4 or >4KB extensionless HLS)
          if (!isMaxContentLengthError(error)) {
            throw error;
          }
          const headResponse = await axios.head(url, {
            headers: requestHeaders,
            httpAgent: checkHttpAgent,
            httpsAgent: checkHttpsAgent,
            timeout: CHECK_TIMEOUT_MS,
            signal,
            maxRedirects: 2,
            beforeRedirect,
          });
          const headType = String(
            headResponse.headers?.["content-type"] ?? "",
          ).toLowerCase();
          if (isHtmlContentType(headType)) {
            return { status: "dead", reason: "html_response" };
          }
          if (/mpegurl/i.test(headType)) {
            return fetchManifest("hls");
          }
          if (/dash\+xml/i.test(headType)) {
            return fetchManifest("dash");
          }
          if (/^video\//i.test(headType)) {
            const rawLen = headResponse.headers?.["content-length"];
            if (rawLen !== undefined && Number(rawLen) === 0) {
              return { status: "dead", reason: "empty_body" };
            }
            return {
              status: "ok",
              media: {
                fetchedUrl: headResponse.request?.res?.responseUrl ?? url,
                headerKey: signature,
                playlist: null,
              },
            };
          }
          return { status: "error", reason: "unverified_range_fallback" };
        }
      }, signal);

      if (result.status === "ok") {
        cachePositiveCheck(cacheKey, url, result.media);
      }
      recordValidateMetric(
        result.status === "ok"
          ? "ok"
          : result.status === "dead"
            ? "dead"
            : "failed",
      );
      return result;
    } catch (error) {
      const classified = classifyMediaError(error);
      recordValidateMetric(classified.status === "dead" ? "dead" : "failed");
      return classified;
    }
  };

  return once(cacheKey, run);
}

export async function validateLink(
  url: string,
  raw?: Record<string, string>,
): Promise<Playlist | null> {
  const result = await checkLink(url, raw);
  return result.status === "ok" ? result.media : null;
}

export async function checkPixeldrainLink(
  url: string,
): Promise<PixeldrainCheckResult> {
  if (!isSafePublicUrl(url)) {
    return { status: "dead", reason: "unsafe_url" };
  }
  const infoUrl = getPixeldrainInfoUrl(url);
  if (!infoUrl || !isSafePublicUrl(infoUrl)) {
    return { status: "dead", reason: "invalid_pixeldrain_url" };
  }

  const cacheKey = `validate:pixeldrain:${hashSHA256(infoUrl)}`;
  const cached = cache.get<{ canDownload: boolean }>(cacheKey);
  if (cached) {
    return { status: "ok", canDownload: cached.canDownload };
  }

  const run = async (): Promise<PixeldrainCheckResult> => {
    const innerCached = cache.get<{ canDownload: boolean }>(cacheKey);
    if (innerCached) {
      return { status: "ok", canDownload: innerCached.canDownload };
    }

    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    try {
      const result = await checks(
        async (): Promise<PixeldrainCheckResult> => {
          const response = await axios.get(infoUrl, {
            headers: {
              "User-Agent": ENV.USER_AGENT,
              Accept: "application/json",
            },
            httpAgent: checkHttpAgent,
            httpsAgent: checkHttpsAgent,
            timeout: CHECK_TIMEOUT_MS,
            signal,
            maxContentLength: INFO_MAX_BYTES,
            maxRedirects: 2,
            beforeRedirect(options) {
              assertSafeMediaRedirect(infoUrl, undefined, options["href"]);
            },
          });
          const data = response.data as
            | {
                success?: boolean;
                value?: string;
                id?: string;
                can_download?: boolean;
              }
            | undefined;
          if (!data || typeof data !== "object") {
            return { status: "error", reason: "invalid_pixeldrain_response" };
          }
          if (data.success === false) {
            if (
              data.value === "file_not_found" ||
              data.value === "not_found"
            ) {
              return { status: "dead", reason: data.value };
            }
            return {
              status: "error",
              reason: String(data.value ?? "pixeldrain_error"),
            };
          }
          if (typeof data.id === "string" && data.id.length > 0) {
            return {
              status: "ok",
              canDownload: data.can_download !== false,
            };
          }
          return { status: "error", reason: "invalid_pixeldrain_response" };
        },
        signal,
      );
      if (result.status === "ok") {
        cache.set(
          cacheKey,
          { canDownload: result.canDownload },
          CHECK_CACHE_TTL_MS,
        );
      }
      recordValidateMetric(
        result.status === "ok"
          ? "ok"
          : result.status === "dead"
            ? "dead"
            : "failed",
      );
      return result;
    } catch (error) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;
      if (status !== undefined && PIXELDRAIN_DEAD_HTTP_STATUSES.has(status)) {
        recordValidateMetric("dead");
        return { status: "dead", reason: `http_${status}` };
      }
      recordValidateMetric("failed");
      const code = axios.isAxiosError(error) ? error.code : undefined;
      return {
        status: "error",
        reason:
          status !== undefined ? `http_${status}` : (code ?? "request_failed"),
      };
    }
  };

  return once(cacheKey, run);
}
