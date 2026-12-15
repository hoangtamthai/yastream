import { ENV } from "./env.js";
import { StreamInfo, toQuality } from "./info.js";

export function formatStreamTitle(
  title: string,
  year?: number,
  season?: number,
  episode?: number,
  info?: StreamInfo,
) {
  let titleWithYear = title;
  if (year && !Number.isNaN(year)) {
    titleWithYear = title.includes(year.toString()) ? title : `${title} ${year}`;
  }

  const displayHours = info?.hours ? `${info.hours} hours` : "";
  const displayMinutes = info?.minutes ? `${info.minutes} minutes` : "";
  const displayTime = `${displayHours} ${displayMinutes}`.trim();
  const sizeParts = [
    info?.size ? `${info.size.toFixed(2)} GB` : "",
    info?.resolution ? toQuality(info.resolution) : "",
  ].filter(Boolean);
  const displaySizeResolution = sizeParts.join(" | ");

  const formatTitle =
    season !== undefined
      ? `${title} S${season.toString().padStart(2, "0")}${
          episode !== undefined
            ? `E${episode.toString().padStart(2, "0")}`
            : ""
        }`
      : titleWithYear;
  const fullTitle = [formatTitle, displayTime, displaySizeResolution]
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
      return "";
    })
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
      return "";
    })
    .trim();
  return { title: cleanTitle, season };
}

export function normalize(str: string) {
  let result = str.toLowerCase();
  for (const matchIgnore of ENV.MATCH_IGNORES) {
    result = result.replaceAll(matchIgnore.toLowerCase(), "");
  }
  return result
    .replace(/(\d+)(st|nd|rd|th)/g, "$1") // fix 2nd season -> 2 season
    .replace(/[\u2018\u2019\u00b4\u201a]/g, "'") // fix quotes
    .replace(/[^a-z0-9\s']/g, " ") // only character, space and quote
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
 * Parse a human-readable size string (e.g. "1.2 GB", "512 MB") into GB string.
 */
export function parseSizeToGb(sizeText: string): string {
  const trimmed = sizeText.trim();
  if (trimmed.includes("GB")) {
    return trimmed.replace(/GB/i, "").trim();
  }
  if (trimmed.includes("MB")) {
    const mb = parseFloat(trimmed.replace(/MB/i, "").trim());
    return Number.isFinite(mb) ? (mb / 1024).toFixed(2) : "";
  }
  return "";
}
