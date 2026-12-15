import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EStream, StreamInsert } from "../db/schema/stream.js";
import { axiosGet } from "./axios.js";
import { ENV } from "./env.js";
import { handleError, ProbeInfoError } from "./error.js";
import { Logger } from "./logger.js";
import { getWebshareProxyUrl } from "./proxy/webshare.js";

const execFileAsync = promisify(execFile);
const logger = new Logger("INFO");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const CANONICAL_HEADER_NAMES: Record<string, string> = {
  "user-agent": "User-Agent",
  referer: "Referer",
  origin: "Origin",
  cookie: "Cookie",
  accept: "Accept",
  "accept-language": "Accept-Language",
};

export function sanitizeRequestHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.replace(/[\r\n:]+/g, "").trim();
    const lowerKey = key.toLowerCase();
    if (!lowerKey || HOP_BY_HOP_HEADERS.has(lowerKey)) continue;
    if (typeof rawValue !== "string") continue;
    const value = rawValue.replace(/[\r\n]+/g, "").trim();
    if (!value) continue;
    sanitized[CANONICAL_HEADER_NAMES[lowerKey] ?? key] = value;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export interface StreamInfo {
  size?: number;
  hours?: number;
  minutes?: number;
  resolution?: Resolution;
}

export interface Resolution {
  width: number;
  height: number;
}
export interface ProbeStream extends Resolution {
  bit_rate?: number | string;
}

interface ProbeInfo {
  streams: ProbeStream[];
  format: {
    duration: number | string;
    size: number | string | null;
    bit_rate?: number | string;
  };
}
export type Quality = "2160p" | "1080pHD" | "1080p" | "720p" | "480p";

export function checkWorkingStream(info: StreamInfo | undefined) {
  if (!info) return false;
  return (
    info.resolution !== undefined ||
    info.size !== undefined ||
    info.hours !== undefined ||
    info.minutes !== undefined
  );
}

export async function probeStreamInfo(
  url: string,
  headers?: Record<string, string>,
): Promise<StreamInfo | undefined> {
  let info: StreamInfo | undefined = undefined;
  const sanitizedHeaders = sanitizeRequestHeaders(headers);
  try {
    const uri = new URL(url);
    if (uri.protocol !== "http:" && uri.protocol !== "https:") {
      return undefined;
    }
    if (uri.pathname.endsWith(".m3u8")) {
      info = await probeM3u8(url, sanitizedHeaders);
    } else {
      info = await probeMp4(url, sanitizedHeaders);
    }
  } catch (error) {
    handleError(error, logger, `Fail to probe stream info | ${url}`);
  }
  return info;
}

function extractResolution(streams?: ProbeStream[]): Resolution | undefined {
  const first = streams?.[0];
  if (
    first &&
    typeof first.width === "number" &&
    typeof first.height === "number" &&
    first.width > 0 &&
    first.height > 0
  ) {
    return { width: first.width, height: first.height };
  }
  return undefined;
}

async function probeMp4(
  url: string,
  headers?: Record<string, string>,
): Promise<StreamInfo | undefined> {
  logger.log(`GET mp4 info | ${url}`);
  const data = await getProbeInfo(url, headers);
  if (!data) return undefined;
  const duration = Number(data.format?.duration);
  const info: StreamInfo = {};
  if (Number.isFinite(duration) && duration > 0) {
    info.hours = getHours(duration);
    info.minutes = getMinutes(duration);
  }
  const resolution = extractResolution(data.streams);
  if (resolution) info.resolution = resolution;
  const gb = Number(data.format?.size);
  if (Number.isFinite(gb) && gb > 0) info.size = gb;
  return checkWorkingStream(info) ? info : undefined;
}

function getHours(durationSeconds: number) {
  return Math.floor(durationSeconds / 3600);
}

function getMinutes(durationSeconds: number) {
  return Math.floor((durationSeconds / 60) % 60);
}

async function probeM3u8(
  url: string,
  headers?: Record<string, string>,
): Promise<StreamInfo | undefined> {
  logger.log(`GET m3u8 | ${url}`);
  const data = await axiosGet<string>(url, headers ? { headers } : undefined);
  if (!data) return undefined;
  const lines = data.split(/\r?\n/);

  let totalDuration = 0;
  let totalSizeInBytes = 0;
  let firstSegmentUrl: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#EXTINF:")) {
      const currentDuration = parseFloat(
        line.split(":")[1]?.replace(",", "") || "",
      );
      if (Number.isFinite(currentDuration)) {
        totalDuration += currentDuration;
      }
    } else if (!firstSegmentUrl && !line.startsWith("#")) {
      if (line.startsWith("http")) {
        firstSegmentUrl = line;
      } else if (line.startsWith("//")) {
        firstSegmentUrl = `https:${line}`;
      } else {
        firstSegmentUrl = new URL(line, url).toString();
      }
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      const length = parseInt(line.split(":")[1]?.split("@")[0] || "", 10);
      if (Number.isFinite(length)) {
        totalSizeInBytes += length;
      }
    }
  }

  let gb = totalSizeInBytes / (1024 * 1024 * 1024);
  let probeResult: ProbeInfo | null = null;
  logger.debug(`First segment ${firstSegmentUrl}`);
  try {
    if (firstSegmentUrl && isValidSegmentUrl(firstSegmentUrl)) {
      probeResult = await getProbeInfo(firstSegmentUrl, headers);
    } else {
      probeResult = await getProbeInfo(url, headers);
    }
  } catch (error) {
    handleError(error, logger, `Fail to probe stream info | ${url}`);
  }

  const probeDuration = Number(probeResult?.format?.duration);
  if (Number.isFinite(probeDuration) && probeDuration > 0 && totalDuration === 0) {
    totalDuration = probeDuration;
  }

  const info: StreamInfo = {};
  if (totalDuration > 0) {
    info.hours = getHours(totalDuration);
    info.minutes = getMinutes(totalDuration);
  }
  const probeSize = Number(probeResult?.format?.size);
  if (gb === 0 && Number.isFinite(probeSize) && probeSize > 0) {
    gb = probeSize;
  }
  if (gb > 0) info.size = gb;

  const resolution = extractResolution(probeResult?.streams);
  if (resolution) info.resolution = resolution;

  if (resolution) {
    logger.log(
      `${url} | ${info.hours ?? 0} hours ${info.minutes ?? 0} minutes, ${gb.toFixed(2)} GB, ${resolution.width} x ${resolution.height}`,
    );
  }
  return checkWorkingStream(info) ? info : undefined;
}

function isValidSegmentUrl(url: string) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith("ts") || pathname.endsWith("png");
  } catch {
    return false;
  }
}

export function getFfprobeArgs(
  url: string,
  headers?: Record<string, string>,
): string[] {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProbeInfoError(`Unsupported protocol: ${parsed.protocol}`);
  }
  const args = [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "format=duration,size",
    "-show_entries",
    "stream=width,height,bit_rate",
    "-of",
    "json",
    "-allowed_segment_extensions",
    "ALL",
    "-extension_picky",
    "0",
  ];
  const sanitizedHeaders = sanitizeRequestHeaders(headers);
  if (sanitizedHeaders) {
    const headerLines =
      Object.entries(sanitizedHeaders)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\r\n") + "\r\n";
    args.push("-headers", headerLines);
  }
  if (ENV.PROXY_WEBSHARE_FFPROBE_ENABLED) {
    const proxyUrl = getWebshareProxyUrl();
    if (proxyUrl) {
      args.push("-http_proxy", proxyUrl);
    }
  }
  args.push(url);
  return args;
}

export async function getProbeInfo(
  url: string,
  headers?: Record<string, string>,
): Promise<ProbeInfo | null> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      getFfprobeArgs(url, headers),
      {
        timeout: 10000,
      },
    );
    const data: ProbeInfo = JSON.parse(stdout);
    const bitRate = Number(data.streams?.[0]?.bit_rate);
    const duration = Number(data.format?.duration);
    const rawSize = Number(data.format?.size);
    if (Number.isFinite(bitRate) && Number.isFinite(duration) && bitRate > 0 && duration > 0) {
      data.format.size = (bitRate * duration) / 8 / (1024 * 1024 * 1024);
    } else if (Number.isFinite(rawSize) && rawSize > 0) {
      data.format.size = rawSize / (1024 * 1024 * 1024);
    } else if (data.format) {
      data.format.size = 0;
    }
    return data;
  } catch {
    throw new ProbeInfoError("FFprobe failed");
  }
}

export function toQuality(resolution: Resolution) {
  const { width, height } = resolution;
  if (width >= 3840 || height >= 2160) return "4K";
  if (width >= 1920 || height >= 800) return "1080p";
  if (width >= 1280 || height >= 534) return "720p";
  if (width >= 854 || height >= 480) return "480p";
  return "SD";
}

// 1080p -> 1920x1080, 720p -> 1280x720, 480p -> 854x480
export function toResolution(quality: Quality): Resolution {
  switch (quality) {
    case "2160p":
      return { width: 3840, height: 2160 };
    case "1080pHD":
    case "1080p":
      return { width: 1920, height: 1080 };
    case "720p":
      return { width: 1280, height: 720 };
    case "480p":
    default:
      return { width: 854, height: 480 };
  }
}

/**
 * Serialize StreamInfo fields onto a Stream DB row (duration stored in seconds to match parseInfo).
 */
export function applyStreamInfoToRow(
  row: Pick<StreamInsert, "resolution" | "size" | "duration">,
  info?: StreamInfo,
) {
  if (!info) return;
  if (info.resolution) {
    row.resolution = `${info.resolution.width}x${info.resolution.height}`;
  }
  if (info.size !== undefined && Number.isFinite(info.size) && info.size > 0) {
    row.size = info.size.toFixed(2);
  }
  if (info.hours !== undefined || info.minutes !== undefined) {
    const totalSeconds = (info.hours ?? 0) * 3600 + (info.minutes ?? 0) * 60;
    if (totalSeconds > 0) {
      row.duration = totalSeconds.toString();
    }
  }
}

export function parseInfo(stream: EStream) {
  const info: StreamInfo = {};
  if (stream.size) {
    const size = parseFloat(stream.size);
    if (Number.isFinite(size) && size > 0) info.size = size;
  }
  if (stream.duration) {
    const seconds = parseInt(stream.duration, 10);
    if (Number.isFinite(seconds) && seconds > 0) {
      info.hours = getHours(seconds);
      info.minutes = getMinutes(seconds);
    }
  }
  if (stream.resolution) {
    const [widthStr, heightStr] = stream.resolution.split("x");
    const width = widthStr ? parseInt(widthStr, 10) : NaN;
    const height = heightStr ? parseInt(heightStr, 10) : NaN;
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      info.resolution = { width, height };
    }
  }
  return info;
}
