import { ENV } from "./env.js";
import { StreamInfo, toQuality } from "./info.js";

const SORTED_MATCH_IGNORES = [...ENV.MATCH_IGNORES]
  .map((term) => term.toLowerCase().trim())
  .filter(Boolean)
  .sort((a, b) => b.length - a.length);

export function formatStreamInfo(info?: StreamInfo): string {
  if (!info) return "";
  const displayHours = info.hours ? `${info.hours} hours` : "";
  const displayMinutes = info.minutes ? `${info.minutes} minutes` : "";
  const displayTime = `${displayHours} ${displayMinutes}`.trim();
  const sizeParts = [
    info.size ? `${info.size.toFixed(2)} GB` : "",
    info.resolution ? toQuality(info.resolution) : "",
  ].filter(Boolean);
  const displaySizeResolution = sizeParts.join(" | ");
  return [displayTime, displaySizeResolution]
    .filter((item) => item.trim().length > 0)
    .join("\n");
}

export function formatStreamTitle(
  title: string,
  year?: number,
  season?: number,
  episode?: number,
  info?: StreamInfo,
) {
  let titleWithYear = title;
  if (year && !Number.isNaN(year)) {
    titleWithYear = title.includes(year.toString())
      ? title
      : `${title} ${year}`;
  }

  const formatTitle =
    season !== undefined
      ? `${title} S${season.toString().padStart(2, "0")}${
          episode !== undefined ? `E${episode.toString().padStart(2, "0")}` : ""
        }`
      : titleWithYear;
  const infoText = formatStreamInfo(info);
  const fullTitle = [formatTitle, infoText]
    .filter((item) => item.trim().length > 0)
    .join("\n");
  return info ? fullTitle : formatTitle;
}

const YEAR_SYNTAX_REGEX = /\s*\((\d{4})\)\s*/g;
export function extractTitle(rawTitle: string) {
  let year: number | undefined;
  const cleanTitle = rawTitle
    .replace(YEAR_SYNTAX_REGEX, (_match, yearGroup) => {
      year = parseInt(yearGroup, 10);
      return " ";
    })
    .replace(/\s+/g, " ")
    .trim();
  const { title, season } = extractSeason(cleanTitle);
  return { title, year, season };
}

export function extractSeason(rawTitle: string) {
  // title: Heart Signal Season 5
  let season: number | undefined;
  const cleanTitle = rawTitle
    .replace(/Season\s+(\d+)/i, (_match, seasonGroup) => {
      season = parseInt(seasonGroup, 10);
      return " ";
    })
    .replace(/\s+/g, " ")
    .trim();
  return { title: cleanTitle, season };
}

export function normalize(str: string) {
  let result = str
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLowerCase();
  for (const matchIgnore of SORTED_MATCH_IGNORES) {
    result = result.replaceAll(matchIgnore, "");
  }
  return result
    .replace(/(\d+)(st|nd|rd|th)/g, "$1") // fix 2nd season -> 2 season
    .replace(/[\u2018\u2019\u00b4\u201a]/g, "'") // fix quotes
    .replace(/[^\p{L}\p{M}\p{N}\s']/gu, " ")
    .replace(/\s+/g, " ") // no extra spaces
    .trim();
}

const REQUIRED_QUERY_URLS = ["mixdrop", "dramacool", "dood", "masuketin"];
export function cleanUrl(url: string) {
  const sanitized = url.replace(/[\x00-\x1F\x7F]/g, "").trim();
  if (REQUIRED_QUERY_URLS.some((queryUrl) => sanitized.includes(queryUrl))) {
    return sanitized;
  }
  return sanitized.replace(/\?.*$/, "");
}

export function parseOrigin(url: string) {
  return new URL(url).origin;
}

/**
 * Parse a release year safely in UTC without local-timezone off-by-one shifts.
 */
export function safeParseYear(
  value: number | string | undefined | null,
  fallbackYear = new Date().getUTCFullYear(),
): number {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1900 && value <= 2100
      ? value
      : fallbackYear;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const leadingYear = /^(\d{4})(?:$|\D)/.exec(trimmed);
    if (leadingYear?.[1]) {
      const y = parseInt(leadingYear[1], 10);
      if (y >= 1900 && y <= 2100) return y;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      const y = parsed.getUTCFullYear();
      if (y >= 1900 && y <= 2100) return y;
    }
  }
  return fallbackYear;
}

/**
 * Parse a human-readable size string (e.g. "1.2 GB", "512 MB") into GB string.
 */
export function parseSizeToGb(sizeText: string): string {
  const trimmed = sizeText.trim();
  if (/gb/i.test(trimmed)) {
    const gb = parseFloat(trimmed.replace(/gb/i, "").trim());
    return Number.isFinite(gb) && gb > 0
      ? gb.toFixed(2).replace(/\.00$/, "")
      : "";
  }
  if (/mb/i.test(trimmed)) {
    const mb = parseFloat(trimmed.replace(/mb/i, "").trim());
    return Number.isFinite(mb) && mb > 0 ? (mb / 1024).toFixed(2) : "";
  }
  return "";
}
