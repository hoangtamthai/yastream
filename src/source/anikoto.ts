import {
  CatalogHandlerArgs,
  ContentType,
  MetaDetail,
  MetaPreview,
  MetaVideo,
  Stream,
  Subtitle,
} from "@stremio-addon/sdk";
import * as cheerio from "cheerio";
import {
  createDecipheriv,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { token_sort_ratio } from "fuzzball";
import { upsertProviderContent } from "../db/queries.js";
import { Prefix, UserConfig } from "../lib/manifest.js";
import ProviderService from "../service/provider/provider-service.js";
import { axiosGet } from "../utils/axios.js";
import { cache, TTL_MS } from "../utils/cache.js";
import {
  createSingleflight,
  mapWithConcurrency,
} from "../utils/concurrency.js";
import { ANIKOTO_ORIGIN, MEGAPLAY_ORIGIN } from "../utils/constant.js";
import { getOrigin } from "../utils/domain.js";
import { ENV } from "../utils/env.js";
import { handleError } from "../utils/error.js";
import { extractTitle, formatStreamTitle, normalize } from "../utils/format.js";
import { matchTitle } from "../utils/fuse.js";
import { probeStreamInfo } from "../utils/info.js";
import { findCountryCodes, iso639FromCountryCode } from "../utils/language.js";
import { isSafePublicUrl } from "../utils/url-validation.js";
import { ContentDetail } from "./meta.js";
import { BaseProvider } from "./provider.js";
import { tmdb } from "./tmdb.js";

const MEGAPLAY_MEDIA_REFERER = `${MEGAPLAY_ORIGIN}/`;
const MEGAPLAY_FALLBACK_ROUTE = "stream/getSources";
const MEGAPLAY_SCRIPT_LOOKUPS = 3;
const MEGAPLAY_POOL_PATH = /^\/anime\/[0-9a-f]{32}\/[0-9a-f]{32}\//i;
const PAGE_SIZE = 30;
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
const MAX_SUBTITLE_REDIRECTS = 2;
const MAX_MEGAPLAY_REDIRECTS = 3;

const MEGAPLAY_ENC_KEY = Buffer.alloc(32);
MEGAPLAY_ENC_KEY.write("i?LMTAx0Q6,:}50U");
const MEGAPLAY_ENC_IV = Buffer.from("W0;27ToaUpl_P%'c");

const ANIKOTO_SUBTITLE_SECRET = createHash("sha256")
  .update("yastream:anikoto:subtitle:v1:")
  .update(ENV.DEBUG_KEY || ENV.TMDB_API_KEY)
  .digest();

const ANIKOTO_SORT: Record<string, string> = {
  Latest: "latest-updated",
  Popular: "most-viewed",
  Top: "score",
};

const TYPE_LABEL_RE =
  /^(TV|TV_SHORT|TV Special|Movie|ONA|OVA|Special|Music|PV|CM)$/i;

type Audio = "sub" | "dub";

export interface AnikotoCard {
  slug: string;
  title: string;
  altTitle?: string;
  poster?: string;
  type: ContentType;
  year?: number;
}

export interface AnikotoWatch {
  slug: string;
  animeId?: string;
  title: string;
  altTitle?: string;
  description?: string;
  poster?: string;
  year: number;
  type: ContentType;
  episodeCount?: number;
  released?: string;
  genres?: string[];
}

export interface AnikotoEpisode {
  number: number;
  ids?: string;
  sub: boolean;
  dub: boolean;
  timestamp?: number;
  malId?: number;
}

interface MegaPlaySkip {
  intro?: [number, number];
  outro?: [number, number];
}

interface AnikotoEmbed {
  audio: Audio;
  embedUrl: string;
  referer: string;
  skip?: MegaPlaySkip;
}

export interface MegaPlayTrack {
  file: string;
  label: string;
  kind?: string;
  default?: boolean;
}

interface MegaPlayResult {
  embedUrl: string;
  origin: string;
  masterUrl?: string;
  subtitles: MegaPlayTrack[];
  skip?: MegaPlaySkip;
  embedAvailable: boolean;
}

interface AnikotoEpisodeResponse {
  result?: string;
}

interface AnikotoServerResponse {
  result?: string;
}

interface AnikotoResolveResult {
  url?: string;
  skip_data?: unknown;
}

interface AnikotoResolveResponse extends AnikotoResolveResult {
  status?: number;
  result?: AnikotoResolveResult;
}

interface CdnHealth {
  fallback?: string;
  failed: string[];
  expiresAt: number;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function absoluteUrl(value: string, baseUrl: string): string {
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return value;
  }
}

function safeHttpUrl(value: string, baseUrl: string): string | undefined {
  try {
    const parsed = new URL(value, baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function isAvailable(value: string | undefined): boolean {
  return value === undefined || value.trim() === "" || value.trim() === "1";
}

function parseSkipRange(value: unknown): [number, number] | undefined {
  if (Array.isArray(value) && value.length >= 2) {
    const start = Number(value[0]);
    const end = Number(value[1]);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      return [start, end];
    }
  }
  const record = asRecord(value);
  if (record) {
    const start = Number(record.start);
    const end = Number(record.end);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      return [start, end];
    }
  }
  return undefined;
}

function parseSkipTimes(value: unknown): MegaPlaySkip | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const skip: MegaPlaySkip = {};
  const intro = parseSkipRange(record.intro);
  const outro = parseSkipRange(record.outro);
  if (intro) skip.intro = intro;
  if (outro) skip.outro = outro;
  return skip.intro || skip.outro ? skip : undefined;
}

function filterCardsByType(
  cards: AnikotoCard[],
  type: ContentType,
): AnikotoCard[] {
  return cards.filter((card) =>
    type === "movie" ? card.type === "movie" : card.type !== "movie",
  );
}

function subtitleLanguage(label: string): string {
  const [countryCode] = findCountryCodes(label);
  if (countryCode) return iso639FromCountryCode(countryCode);
  if (label.toLowerCase().includes("english")) return "eng";
  return "und";
}

/**
 * Decrypt MegaPlay's `enc` payload. The key is zero-padded to 32 bytes by the
 * client script, so this is AES-256-CBC rather than AES-128-CBC.
 */
export function decryptMegaPlaySources(encoded: string): string | null {
  try {
    const ciphertext = Buffer.from(encoded.trim(), "base64url");
    if (ciphertext.length === 0) return null;
    const decipher = createDecipheriv(
      "aes-256-cbc",
      MEGAPLAY_ENC_KEY,
      MEGAPLAY_ENC_IV,
    );
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

/** The master URL hidden in one `getSources` answer, if it carries one. */
export function parseMegaPlaySourceFile(answer: unknown): string | null {
  const record = asRecord(answer);
  if (!record) return null;

  const sources = record.sources;
  if (Array.isArray(sources)) {
    const first = asRecord(sources[0]);
    const file = asString(first?.file);
    if (file) return file;
  } else {
    const source = asRecord(sources);
    const file = asString(source?.file);
    if (file) return file;
  }

  const encrypted = asString(record.enc);
  if (!encrypted) return null;
  const decrypted = decryptMegaPlaySources(encrypted);
  if (!decrypted) return null;
  try {
    return asString(asRecord(JSON.parse(decrypted))?.file) ?? null;
  } catch {
    return null;
  }
}

/** The `getSources` routes named by MegaPlay's own client script. */
export function parseMegaPlayRoutes(script: string): string[] {
  const routes = new Set<string>();
  for (const match of script.matchAll(/["'](stream\/getSources[\w/-]*)/gi)) {
    if (match[1]) routes.add(match[1]);
  }
  return [...routes].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/** A playlist is playable when it names at least one variant or segment. */
export function megaPlayManifestCanPlay(
  body: string | null | undefined,
): boolean {
  if (!body) return false;
  const lines = body.trimStart().split(/\r?\n/);
  if (lines[0]?.trim() !== "#EXTM3U") return false;
  let expectsUri = false;
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (expectsUri && line.length > 0 && !line.startsWith("#")) {
      return true;
    }
    expectsUri =
      line.startsWith("#EXT-X-STREAM-INF:") || line.startsWith("#EXTINF:");
  }
  return false;
}

/**
 * The single-rendition playlist that sits beside a MegaPlay `master.m3u8`.
 * `index-f1.m3u8` is the newer sibling seen on some encodes.
 */
export function megaPlayRenditionUrl(
  masterUrl: string,
  filename = "index-f1-v1-a1.m3u8",
): string | null {
  try {
    const url = new URL(masterUrl);
    if (!url.pathname.endsWith("/master.m3u8")) return null;
    url.pathname = `${url.pathname.slice(0, -"master.m3u8".length)}${filename}`;
    return url.toString();
  } catch {
    return null;
  }
}

/** The highest-bandwidth variant named by a MegaPlay master playlist. */
export function megaPlayBestVariant(
  masterUrl: string,
  manifest: string,
): string | null {
  const lines = manifest.split(/\r?\n/).map((line) => line.trim());
  let best: { bandwidth: number; url: string } | null = null;
  for (let index = 0; index < lines.length; index++) {
    const tag = lines[index]!;
    if (!tag.startsWith("#EXT-X-STREAM-INF:")) continue;
    const uri = lines[index + 1];
    if (!uri || uri.startsWith("#")) continue;
    const bandwidth = Number(/BANDWIDTH=(\d+)/i.exec(tag)?.[1] ?? 0);
    if (best && bandwidth <= best.bandwidth) continue;
    best = { bandwidth, url: absoluteUrl(uri, masterUrl) };
  }
  return best?.url ?? null;
}

/**
 * Move a subtitle onto the host that just served the manifest only when the
 * subtitle host is marked failed or was swapped away alongside the original
 * stream host. Dedicated subtitle hosts (e.g. `mysubsplay.com`) are preserved.
 */
export function megaPlaySubtitleOnStreamHost(
  subtitleUrl: string,
  streamUrl: string | undefined,
  originalStreamUrl?: string,
  failedHosts?: readonly string[],
): string {
  if (!streamUrl) return subtitleUrl;
  try {
    const subtitle = new URL(subtitleUrl);
    const stream = new URL(streamUrl);
    if (subtitle.protocol !== "https:" || stream.protocol !== "https:") {
      return subtitleUrl;
    }
    if (
      !MEGAPLAY_POOL_PATH.test(subtitle.pathname) ||
      !MEGAPLAY_POOL_PATH.test(stream.pathname)
    ) {
      return subtitleUrl;
    }
    if (subtitle.hostname === stream.hostname) return subtitleUrl;

    const isFailed = Boolean(failedHosts?.includes(subtitle.hostname));
    let isSwappedOriginal = false;
    if (originalStreamUrl) {
      try {
        const original = new URL(originalStreamUrl);
        isSwappedOriginal =
          original.hostname === subtitle.hostname &&
          original.hostname !== stream.hostname;
      } catch {
        isSwappedOriginal = false;
      }
    }
    if (!isFailed && !isSwappedOriginal) return subtitleUrl;

    subtitle.hostname = stream.hostname;
    return subtitle.toString();
  } catch {
    return subtitleUrl;
  }
}

/** The subtitle tracks in a `getSources` answer. */
export function parseMegaPlayTracks(
  answer: unknown,
  streamUrl?: string,
  originalStreamUrl?: string,
  failedHosts?: readonly string[],
): MegaPlayTrack[] {
  const record = asRecord(answer);
  if (!record || !Array.isArray(record.tracks)) return [];

  const tracks: MegaPlayTrack[] = [];
  const seen = new Set<string>();
  for (const rawTrack of record.tracks) {
    const track = asRecord(rawTrack);
    if (!track) continue;
    const kind = asString(track.kind)?.toLowerCase();
    if (kind && kind !== "captions" && kind !== "subtitles") continue;
    const file = asString(track.file);
    if (!file || !file.startsWith("https://")) continue;
    const rewritten = megaPlaySubtitleOnStreamHost(
      file,
      streamUrl,
      originalStreamUrl,
      failedHosts,
    );
    if (seen.has(rewritten)) continue;
    seen.add(rewritten);

    const item: MegaPlayTrack = {
      file: rewritten,
      label: asString(track.label) ?? "Subtitle",
    };
    if (kind) item.kind = kind;
    if (track.default === true) item.default = true;
    tracks.push(item);
  }
  return tracks;
}

/** The MegaPlay player's file id, including the iframe-less embed shape. */
export function parseMegaPlayFileId(html: string): string | null {
  const $ = cheerio.load(html);
  const player = $("#megaplay-player").first();
  const id =
    player.attr("data-id") ??
    $("[data-id]").first().attr("data-id") ??
    /data-id=["']([^"']+)["']/i.exec(html)?.[1];
  return id && id.trim().length > 0 ? id.trim() : null;
}

export function parseMegaPlayIframe(html: string): string | null {
  const match = /<iframe\b[^>]*\bsrc=["']([^"']+)["']/i.exec(html);
  return match?.[1] ?? null;
}

function megaPlayPageAvailable(html: string): boolean {
  return (
    html.length > 0 && !/<title>\s*Error\b|\berror-container\b/i.test(html)
  );
}

/**
 * Parse Anikoto card markup. Supports both live `.item > .inner` containers
 * (where `.name.d-title` is a sibling of the poster anchor) and compact
 * anchor-wrapped cards.
 */
export function parseAnikotoCards(
  html: string,
  baseUrl: string = ANIKOTO_ORIGIN,
): AnikotoCard[] {
  const $ = cheerio.load(html);
  const cards: AnikotoCard[] = [];
  const seen = new Set<string>();

  const parseContainer = ($root: ReturnType<typeof $>): void => {
    const watchAnchor = $root.is("a[href*='/watch/']")
      ? $root
      : $root.find("a[href*='/watch/']").first();
    const href = watchAnchor.attr("href") ?? "";
    const slug = /\/watch\/([^/?#"']+)/i.exec(href)?.[1];
    if (!slug || seen.has(slug)) return;

    const nameElement = $root.is(".name.d-title")
      ? $root
      : $root.find(".name.d-title").first();
    const title = (
      nameElement.text() ||
      $root.find("img").first().attr("alt") ||
      watchAnchor.attr("title") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    if (!title) return;

    const posterRaw =
      $root.find("img").first().attr("src") ??
      $root.find("img").first().attr("data-src");
    const typeText =
      $root.find(".right").first().text().trim() ||
      $root
        .find(".meta .dot")
        .toArray()
        .map((dot) => $(dot).text().trim())
        .find((text) => TYPE_LABEL_RE.test(text)) ||
      $root
        .find(".meta .m-item label")
        .toArray()
        .map((label) => $(label).text().trim())
        .find((text) => TYPE_LABEL_RE.test(text)) ||
      "";
    const yearText = $root
      .find(".meta .dot")
      .toArray()
      .map((dot) => $(dot).text().trim())
      .find((text) => /^\d{4}$/.test(text));

    const card: AnikotoCard = {
      slug,
      title,
      type: /movie/i.test(typeText) ? "movie" : "series",
    };
    const altTitle = nameElement.attr("data-jp")?.trim();
    if (altTitle) card.altTitle = altTitle;
    if (posterRaw) {
      const poster = safeHttpUrl(posterRaw, baseUrl);
      if (poster) card.poster = poster;
    }
    if (yearText) card.year = parseInt(yearText, 10);

    seen.add(slug);
    cards.push(card);
  };

  $(".item").each((_, element) => {
    const $item = $(element);
    if ($item.find("a[href*='/watch/']").length === 0) return;
    parseContainer($item);
  });

  $("a[href*='/watch/']").each((_, element) => {
    parseContainer($(element));
  });

  return cards;
}

/** Parse the watch page metadata without fetching its episode list. */
export function parseAnikotoWatchPage(
  html: string,
  slug: string,
  baseUrl: string = ANIKOTO_ORIGIN,
): AnikotoWatch | null {
  const $ = cheerio.load(html);
  const titleElement = $("h1.title").first().length
    ? $("h1.title").first()
    : $("h1").first();
  const title = titleElement.text().replace(/\s+/g, " ").trim();
  if (!title) return null;

  const metaTexts: string[] = [];
  $(".bmeta .meta").each((_, element) => {
    const fields = $(element).children("div");
    if (fields.length > 0) {
      fields.each((_, field) => {
        metaTexts.push($(field).text().replace(/\s+/g, " ").trim());
      });
    } else {
      metaTexts.push($(element).text().replace(/\s+/g, " ").trim());
    }
  });
  const premiered = metaTexts.find((text) => /^Premiered:/i.test(text));
  const aired = metaTexts.find((text) => /^Aired:/i.test(text));
  const typeText = metaTexts.find((text) => /^Type:/i.test(text));
  const episodesText = metaTexts.find((text) => /^Episodes:/i.test(text));
  const genresText = metaTexts.find((text) => /^Genres:/i.test(text));

  const year =
    /(\d{4})/.exec(premiered ?? "")?.[1] ??
    /(\d{4})/.exec(aired ?? "")?.[1] ??
    new Date().getFullYear().toString();
  const synopsis = $(".synopsis .shorting .content").first().length
    ? $(".synopsis .shorting .content").first()
    : $(".synopsis").first();
  const description = synopsis
    .text()
    .replace(/\[more\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const posterRaw =
    $('meta[property="og:image"]').attr("content") ??
    $(".binfo .poster img").first().attr("src");
  const names = $(".names").first().text().replace(/\s+/g, " ").trim();
  const altTitle =
    titleElement.attr("data-jp") ?? names.split(";")[0]?.trim() ?? "";

  const watch: AnikotoWatch = {
    slug,
    title,
    year: parseInt(year, 10),
    type: /movie/i.test(typeText ?? "") ? "movie" : "series",
  };

  const animeId = $("[data-anime-id]").first().attr("data-anime-id");
  if (animeId) watch.animeId = animeId;
  if (altTitle && altTitle !== title) watch.altTitle = altTitle;
  if (posterRaw) {
    const poster = safeHttpUrl(posterRaw, baseUrl);
    if (poster) watch.poster = poster;
  }
  if (description) watch.description = description;

  const episodeCount = parseInt(
    /(\d+)/.exec(episodesText ?? "")?.[1] ?? "",
    10,
  );
  if (Number.isFinite(episodeCount)) watch.episodeCount = episodeCount;

  const airedValue = aired?.replace(/^Aired:\s*/i, "").trim();
  const airedStart = airedValue?.split(/\s+to\s+/i)[0];
  if (airedStart) {
    const released = new Date(airedStart);
    if (!Number.isNaN(released.getTime())) {
      watch.released = released.toISOString();
    }
  }

  const genres = genresText
    ?.replace(/^Genres:\s*/i, "")
    .split(",")
    .map((genre) => genre.trim())
    .filter((genre) => genre.length > 0);
  if (genres && genres.length > 0) watch.genres = genres;

  return watch;
}

/** Parse the episode anchors returned by `/ajax/episode/list/{animeId}`. */
export function parseAnikotoEpisodes(html: string): AnikotoEpisode[] {
  const $ = cheerio.load(html);
  const episodes: AnikotoEpisode[] = [];
  const seen = new Set<number>();

  $("a[data-num], a[data-slug]").each((_, element) => {
    const $element = $(element);
    const number = parseInt(
      $element.attr("data-num") ?? $element.attr("data-slug") ?? "",
      10,
    );
    if (!Number.isFinite(number) || seen.has(number)) return;

    const episode: AnikotoEpisode = {
      number,
      sub: isAvailable($element.attr("data-sub")),
      dub: isAvailable($element.attr("data-dub")),
    };
    const ids = $element.attr("data-ids");
    if (ids) episode.ids = ids;
    const timestamp = parseInt($element.attr("data-timestamp") ?? "", 10);
    if (Number.isFinite(timestamp)) episode.timestamp = timestamp;
    const malId = parseInt($element.attr("data-mal") ?? "", 10);
    if (Number.isFinite(malId)) episode.malId = malId;

    seen.add(number);
    episodes.push(episode);
  });

  return episodes.sort((a, b) => a.number - b.number);
}

/**
 * Pick the link id for one audio group. The `<li>` items carry no data-type,
 * so the group has to be read from the surrounding `div[data-type]`.
 */
export function parseAnikotoServerLink(
  html: string,
  audio: Audio,
): string | null {
  const $ = cheerio.load(html);

  const pick = (items: ReturnType<typeof $>): string | null => {
    const elements = items.toArray();
    const preferred = elements.find((element) => {
      const $element = $(element);
      return (
        ($element.attr("data-sv-id") ?? "").toLowerCase() === "e54" ||
        $element.text().toLowerCase().includes("vidstream")
      );
    });
    const chosen = preferred ?? elements[0];
    if (!chosen) return null;
    const linkId = $(chosen).attr("data-link-id");
    return linkId && linkId.trim().length > 0 ? linkId : null;
  };

  const groups = $("div[data-type]").toArray();
  if (groups.length === 0) {
    return pick($("li[data-link-id]"));
  }
  const group = groups.find(
    (element) =>
      ($(element).attr("data-type") ?? "").trim().toLowerCase() === audio,
  );
  if (!group) return null;
  return pick($(group).find("li[data-link-id]"));
}

const ROMAN_SEASONS: Record<number, string> = {
  2: "ii",
  3: "iii",
  4: "iv",
  5: "v",
  6: "vi",
  7: "vii",
  8: "viii",
  9: "ix",
  10: "x",
};

const SPECIAL_LABEL_RE =
  /\b(specials?|ova|ona|mini anime|recap|teaser|pv|picture drama|prologue)\b/i;

function extractNormalizedSeasonNumber(normalized: string): number | undefined {
  const match =
    /(?:^|\s)season\s+(\d+)(?:\s|$)/.exec(normalized) ??
    /(?:^|\s)(\d+)\s+season(?:\s|$)/.exec(normalized);
  if (!match?.[1]) return undefined;
  const parsed = parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Select the best matching Anikoto card for a title and optional season.
 * Handles explicit Season 2+ naming (`Season 2`, `2nd Season`, `Season 2: Subtitle`,
 * Roman numerals like `II`/`III`) without falling back to Season 1.
 */
export function matchAnikotoCard(
  cards: readonly AnikotoCard[],
  title: string,
  year?: number,
  season?: number,
  altTitle?: string,
): AnikotoCard | null {
  if (cards.length === 0) return null;

  const extracted = extractTitle(title);
  const effectiveSeason = season ?? extracted.season;
  const rawBases = [
    extracted.title,
    ...(altTitle ? [extractTitle(altTitle).title] : []),
  ];
  const normalizedBases = Array.from(
    new Set(rawBases.map((value) => normalize(value)).filter(Boolean)),
  );
  if (normalizedBases.length === 0) return null;

  const queryWantsSpecial = normalizedBases.some((base) =>
    SPECIAL_LABEL_RE.test(base),
  );

  if (effectiveSeason && effectiveSeason > 1) {
    const roman = ROMAN_SEASONS[effectiveSeason];
    const seasonMarkerRe = new RegExp(
      `(?:^|\\s)(?:season\\s+${effectiveSeason}|${effectiveSeason}\\s+season)(?:\\s|$)`,
    );

    let best: {
      card: AnikotoCard;
      isSpecial: boolean;
      tier: number;
      score: number;
      extraLen: number;
    } | null = null;

    const consider = (
      card: AnikotoCard,
      norm: string,
      tier: number,
      score: number,
      baseLen: number,
    ) => {
      const isSpecial = !queryWantsSpecial && SPECIAL_LABEL_RE.test(norm);
      const extraLen = Math.max(0, norm.length - baseLen);
      if (
        !best ||
        Number(isSpecial) < Number(best.isSpecial) ||
        (isSpecial === best.isSpecial &&
          (tier < best.tier ||
            (tier === best.tier &&
              (score > best.score ||
                (score === best.score && extraLen < best.extraLen)))))
      ) {
        best = { card, isSpecial, tier, score, extraLen };
      }
    };

    for (const card of cards) {
      const cardTitles = [
        card.title,
        ...(card.altTitle && card.altTitle !== card.title
          ? [card.altTitle]
          : []),
      ];

      for (const cardTitle of cardTitles) {
        const norm = normalize(cardTitle);
        if (!norm) continue;
        const explicitSeason = extractNormalizedSeasonNumber(norm);
        if (explicitSeason !== undefined && explicitSeason !== effectiveSeason) {
          continue;
        }

        for (const base of normalizedBases) {
          const exactPatterns = [
            `${base} season ${effectiveSeason}`,
            `${base} ${effectiveSeason} season`,
            `${base} ${effectiveSeason}`,
            ...(roman ? [`${base} ${roman}`] : []),
          ];
          if (exactPatterns.includes(norm)) {
            consider(card, norm, 1, 100, base.length);
            continue;
          }

          const prefixPatterns = [
            `${base} season ${effectiveSeason} `,
            `${base} ${effectiveSeason} season `,
            ...(roman ? [`${base} ${roman} `] : []),
          ];
          if (prefixPatterns.some((prefix) => norm.startsWith(prefix))) {
            consider(card, norm, 2, 100, base.length);
            continue;
          }

          if (seasonMarkerRe.test(norm)) {
            const stripped = norm
              .replace(seasonMarkerRe, " ")
              .replace(/\s+/g, " ")
              .trim();
            const tokenScore = token_sort_ratio(base, stripped);
            if (tokenScore >= ENV.MIN_MATCHING_SCORE) {
              consider(card, norm, 3, tokenScore, base.length);
            }
          }
        }
      }
    }

    return best ? (best as { card: AnikotoCard }).card : null;
  }

  const seasonOneCards = cards.filter((card) => {
    const titleSeason = extractNormalizedSeasonNumber(normalize(card.title));
    if (titleSeason !== undefined && titleSeason > 1) return false;
    if (card.altTitle) {
      const altSeason = extractNormalizedSeasonNumber(normalize(card.altTitle));
      if (altSeason !== undefined && altSeason > 1) return false;
    }
    return true;
  });

  const pool = seasonOneCards.length > 0 ? seasonOneCards : cards;
  const candidates: Array<{ title: string; card: AnikotoCard }> = [];
  for (const card of pool) {
    candidates.push({ title: card.title, card });
    if (card.altTitle && card.altTitle !== card.title) {
      candidates.push({ title: card.altTitle, card });
    }
  }

  try {
    const matched = matchTitle(candidates, title, year, undefined, altTitle);
    return matched[0]?.card ?? null;
  } catch {
    return null;
  }
}

/**
 * Select the requested episode by exact number, allowing a 1-based offset
 * fallback only for single-episode entries or split-cour pages whose numbering
 * starts above 1 (e.g. episodes 13..24).
 */
export function selectAnikotoEpisode(
  episodes: readonly AnikotoEpisode[],
  episode: number,
): AnikotoEpisode | undefined {
  if (episodes.length === 0 || episode < 1) return undefined;
  const exact = episodes.find((item) => item.number === episode);
  if (exact) return exact;
  if (episode === 1 && episodes.length === 1) return episodes[0];
  if (episodes[0]!.number > 1 && episode <= episodes.length) {
    return episodes[episode - 1];
  }
  return undefined;
}

/** A signed URL that lets the addon proxy a Referer-protected subtitle. */
export function createAnikotoSubtitleUrl(upstream: string): string {
  const payload = Buffer.from(upstream, "utf8").toString("base64url");
  const signature = createHmac("sha256", ANIKOTO_SUBTITLE_SECRET)
    .update(payload)
    .digest("base64url");
  return `${getOrigin()}/anikoto/subtitle?token=${encodeURIComponent(
    `${payload}.${signature}`,
  )}`;
}

export function verifyAnikotoSubtitleToken(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;
  const expected = createHmac("sha256", ANIKOTO_SUBTITLE_SECRET)
    .update(payload)
    .digest("base64url");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    return null;
  }
  try {
    const url = Buffer.from(payload, "base64url").toString("utf8");
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !isSafePublicUrl(url)) return null;
    return url;
  } catch {
    return null;
  }
}

export async function fetchAnikotoSubtitle(
  upstreamUrl: string,
): Promise<{ body: string; contentType: string } | null> {
  if (!isSafePublicUrl(upstreamUrl)) return null;

  const cacheKey = `anikoto:sub:${upstreamUrl}`;
  const cached = cache.get(cacheKey) as {
    body: string;
    contentType: string;
  } | null;
  if (cached) return cached;

  try {
    let currentUrl = upstreamUrl;
    for (let redirects = 0; redirects <= MAX_SUBTITLE_REDIRECTS; redirects++) {
      if (!isSafePublicUrl(currentUrl)) return null;
      const parsedCurrent = new URL(currentUrl);
      if (parsedCurrent.protocol !== "https:") return null;

      const response = await fetch(currentUrl, {
        headers: {
          "User-Agent": ENV.USER_AGENT,
          Referer: MEGAPLAY_MEDIA_REFERER,
        },
        signal: AbortSignal.timeout(15000),
        redirect: "manual",
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location || redirects === MAX_SUBTITLE_REDIRECTS) return null;
        const nextUrl = new URL(location, currentUrl).toString();
        const nextParsed = new URL(nextUrl);
        if (nextParsed.protocol !== "https:" || !isSafePublicUrl(nextUrl)) {
          return null;
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!response.ok) return null;

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > MAX_SUBTITLE_BYTES) {
          return null;
        }
      }

      const body = await response.text();
      if (!body.trim() || Buffer.byteLength(body, "utf8") > MAX_SUBTITLE_BYTES) {
        return null;
      }

      const contentType = parsedCurrent.pathname.toLowerCase().endsWith(".srt")
        ? "text/plain; charset=utf-8"
        : "text/vtt; charset=utf-8";
      const result = { body, contentType };
      cache.set(cacheKey, result, TTL_MS.stream);
      return result;
    }
    return null;
  } catch {
    return null;
  }
}

export class AnikotoScraper extends BaseProvider {
  readonly baseUrl = ANIKOTO_ORIGIN;
  readonly supportedPrefix: Prefix[] = [
    Prefix.IMDB,
    Prefix.TMDB,
    Prefix.TVDB,
    Prefix.ANIKOTO,
  ];
  private readonly pageSize = PAGE_SIZE;
  private readonly singleflight = createSingleflight();
  private cdnHealth: CdnHealth | null = null;

  async searchCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
  ): Promise<MetaPreview[]> {
    const search = args.extra.search?.trim();
    if (!search) return [];
    const type = args.type;
    const page = this.getPage(this.pageSize, args.extra.skip);
    const cacheKey = `anikoto:cards:search:${type}:${page}:${search.toLowerCase()}`;

    try {
      let cards: AnikotoCard[] | null = cache.get(cacheKey);
      if (!cards) {
        this.logger.log(`Search | ${search}`);
        const params = new URLSearchParams({
          keyword: search,
          page: page.toString(),
        });
        const url = `${this.baseUrl}/search?${params.toString()}`;
        const html = await this.getHtml(url);
        if (!html) return [];

        const $ = cheerio.load(html);
        const main = $(".ani.items").first();
        cards = filterCardsByType(
          parseAnikotoCards(
            main.length > 0 ? (main.html() ?? "") : html,
            this.baseUrl,
          ),
          type,
        ).slice(0, this.pageSize);
        if (cards.length > 0) {
          cache.set(cacheKey, cards, 30 * 60 * 1000);
        }
      }

      return await mapWithConcurrency(cards, 5, (card) =>
        this.toPreview(card, type, config, false),
      );
    } catch (error) {
      handleError(error, this.logger, `Search failed (${search})`);
      return [];
    }
  }

  async getCatalog(
    args: CatalogHandlerArgs,
    config: UserConfig,
  ): Promise<MetaPreview[]> {
    const { id, type } = args;
    const page = this.getPage(this.pageSize, args.extra.skip);
    const cacheKey = `anikoto:cards:catalog:${id}:${type}:${page}`;

    try {
      let cards: AnikotoCard[] | null = cache.get(cacheKey);
      if (!cards) {
        const [, , name] = id.split(".");
        const sort = ANIKOTO_SORT[name ?? ""] ?? "latest-updated";
        const params = new URLSearchParams({
          page: page.toString(),
          sort,
        });
        if (type === "movie") params.append("term_type[]", "Movie");
        const url = `${this.baseUrl}/filter?${params.toString()}`;
        this.logger.log(`Catalog | ${url}`);
        const html = await this.getHtml(url);
        if (!html) return [];

        const $ = cheerio.load(html);
        const main = $(".ani.items").first();
        cards = filterCardsByType(
          parseAnikotoCards(
            main.length > 0 ? (main.html() ?? "") : html,
            this.baseUrl,
          ),
          type,
        ).slice(0, this.pageSize);
        if (cards.length > 0) {
          cache.set(cacheKey, cards, 60 * 60 * 1000);
        }
      }

      return await mapWithConcurrency(cards, 5, (card) =>
        this.toPreview(card, type, config, true),
      );
    } catch (error) {
      handleError(error, this.logger, `Catalog failed (${id})`);
      return [];
    }
  }

  async getMeta(
    content: ContentDetail,
    type: ContentType,
  ): Promise<MetaDetail | null> {
    const slug = content.anikotoId ?? content.id;
    if (!slug) return null;

    try {
      const watch = await this.getWatch(slug);
      if (!watch) return null;
      this.logger.log(`Meta | ${watch.title} (${slug})`);
      if (this.logger.isDebugEnabled()) {
        this.logger.debug(`Watch | ${JSON.stringify(watch)}`);
      }
      const episodes = watch.animeId
        ? await this.getEpisodes(watch.animeId)
        : [];
      const videos = episodes.map((episode) =>
        this.toMetaVideo(watch, episode),
      );
      const metaType: ContentType = type === "movie" ? "movie" : "series";
      if (videos.length === 0 && metaType === "movie") {
        videos.push(
          this.toMetaVideo(watch, {
            number: 1,
            sub: true,
            dub: true,
          }),
        );
      }

      const meta: MetaDetail = {
        id: `${Prefix.ANIKOTO}:${slug}`,
        type: metaType,
        name: watch.title,
      };
      if (watch.poster) {
        meta.poster = watch.poster;
        meta.background = watch.poster;
      }
      if (watch.description) meta.description = watch.description;
      if (watch.released) meta.released = watch.released;
      if (watch.genres) meta.genres = watch.genres;
      if (videos.length > 0) meta.videos = videos;
      if (metaType === "movie") {
        meta.behaviorHints = {
          defaultVideoId: `${Prefix.ANIKOTO}:${slug}:1:1`,
        };
      }

      if (ENV.DATABASE_ENABLED) {
        try {
          await upsertProviderContent({
            id: `${Prefix.ANIKOTO}:${slug}`,
            contentId: null,
            provider: this.name,
            externalId: slug,
            title: watch.title,
            year: watch.year,
            type: watch.type,
            image: watch.poster ?? null,
            ttl: TTL_MS.provider,
          });
        } catch (error) {
          handleError(
            error,
            this.logger,
            `Failed provider_content sync (${Prefix.ANIKOTO}:${slug})`,
          );
        }
      }

      return meta;
    } catch (error) {
      handleError(error, this.logger, `Meta failed (${slug})`);
      return null;
    }
  }

  async getStreams(
    content: ContentDetail,
    config: UserConfig,
  ): Promise<Stream[]> {
    try {
      const slug = await this.resolveSlug(content);
      if (!slug) return [];
      const episode = content.episode ?? 1;
      const season = content.season ?? 1;
      const streamKey = `streams:${content.type}:${this.name}:${slug}:${season}:${episode}:${config.info}`;
      const cached: Stream[] | null = cache.get(streamKey);
      if (cached) return cached;

      this.logger.log(`Stream | ${content.title} ${slug} ${episode}`);
      const embeds = await this.resolveEpisode(slug, episode);
      if (this.logger.isDebugEnabled()) {
        this.logger.debug(`Stream EMBED | ${JSON.stringify(embeds)}`);
      }
      if (embeds.length === 0) return [];

      const resolvedResults = await Promise.all(
        embeds.map((embed) => this.resolveMegaPlay(embed.embedUrl, embed.referer)),
      );

      const streams: Stream[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < embeds.length; i++) {
        const embed = embeds[i]!;
        const result = resolvedResults[i];
        const audioLabel = embed.audio === "dub" ? "Dub" : "Sub";
        if (result?.masterUrl) {
          if (seen.has(result.masterUrl)) continue;
          seen.add(result.masterUrl);
          const info = config.info
            ? await probeStreamInfo(result.masterUrl, {
                Referer: MEGAPLAY_MEDIA_REFERER,
              })
            : undefined;
          const description = formatStreamTitle(
            `${content.title} | ${audioLabel}`,
            content.year,
            content.type === "series" ? season : undefined,
            content.type === "series" ? episode : undefined,
            info,
          );
          streams.push({
            name: this.displayName,
            description,
            url: result.masterUrl,
            behaviorHints: {
              notWebReady: true,
              bingeGroup: `${this.displayName}-${embed.audio}`,
              filename: `${description}-${this.name}`,
              proxyHeaders: {
                request: {
                  Referer: MEGAPLAY_MEDIA_REFERER,
                },
              },
            },
          });
        } else if (isSafePublicUrl(embed.embedUrl)) {
          if (seen.has(embed.embedUrl)) continue;
          seen.add(embed.embedUrl);
          const description = `${this.name} | ${audioLabel} | MegaPlay embed`;
          streams.push({
            name: this.displayName,
            description,
            externalUrl: embed.embedUrl,
            behaviorHints: {
              notWebReady: true,
              filename: `${description}-${this.name}`,
            },
          });
        }
      }

      if (streams.length > 0 && !streams.some((s) => !s.url)) {
        cache.set(streamKey, streams, TTL_MS.stream);
      }
      this.logger.log(`Streams found: ${streams.length}`);
      return streams;
    } catch (error) {
      handleError(error, this.logger, `Streams failed (${content.title})`);
      return [];
    }
  }

  async getSubtitles(content: ContentDetail): Promise<Subtitle[]> {
    try {
      const slug = await this.resolveSlug(content);
      if (!slug) return [];
      const episode = content.episode ?? 1;
      const subtitleKey = `subtitles:${content.type}:${this.name}:${slug}:${content.season}:${episode}`;
      const cached: Subtitle[] | null = cache.get(subtitleKey);
      if (cached) return cached;

      const embeds = await this.resolveEpisode(slug, episode);
      if (embeds.length === 0) return [];

      const resolvedResults = await Promise.all(
        embeds.map((embed) => this.resolveMegaPlay(embed.embedUrl, embed.referer)),
      );

      const subtitles: Subtitle[] = [];
      const seen = new Set<string>();
      for (const audio of ["sub", "dub"] as Audio[]) {
        const index = embeds.findIndex((item) => item.audio === audio);
        if (index === -1) continue;
        const result = resolvedResults[index];
        if (!result) continue;
        for (const track of result.subtitles) {
          if (seen.has(track.file)) continue;
          seen.add(track.file);
          subtitles.push({
            id: `${this.name}-${audio}-${subtitles.length}`,
            url: createAnikotoSubtitleUrl(track.file),
            lang: subtitleLanguage(track.label),
            label: `${audio === "dub" ? "Dub" : "Sub"} | ${track.label}`,
          });
        }
      }

      if (subtitles.length > 0) {
        cache.set(subtitleKey, subtitles, TTL_MS.stream);
      }
      return subtitles;
    } catch (error) {
      handleError(error, this.logger, `Subtitles failed (${content.title})`);
      return [];
    }
  }

  /** Watch-page metadata; public so the addon's ID resolver can reuse it. */
  async getWatch(slug: string): Promise<AnikotoWatch | null> {
    const cacheKey = `anikoto:watch:${slug}`;
    const cached: AnikotoWatch | null = cache.get(cacheKey);
    if (cached) return cached;

    this.logger.log(`Watch | ${slug}`);
    const html = await this.getHtml(
      `${this.baseUrl}/watch/${encodeURIComponent(slug)}/ep-1`,
    );
    if (!html) return null;
    const watch = parseAnikotoWatchPage(html, slug, this.baseUrl);
    if (watch) cache.set(cacheKey, watch, 60 * 60 * 1000);
    return watch;
  }

  async searchTitle(
    title: string,
    type: ContentType = "series",
    year?: number,
    season?: number,
    altTitle?: string,
  ): Promise<AnikotoCard | null> {
    const extracted = extractTitle(title);
    const search = extracted.title;
    if (!search) return null;
    const effectiveSeason = season ?? extracted.season;
    const cacheKey = `anikoto:title:${type}:${title.toLowerCase()}:${year ?? ""}:${effectiveSeason ?? ""}`;
    const cached: AnikotoCard | null = cache.get(cacheKey);
    if (cached) return cached;

    const fetchSearchCards = async (keyword: string): Promise<AnikotoCard[]> => {
      const params = new URLSearchParams({ keyword, page: "1" });
      const url = `${this.baseUrl}/search?${params.toString()}`;
      const html = await this.getHtml(url);
      if (!html) return [];
      const $ = cheerio.load(html);
      const main = $(".ani.items").first();
      return filterCardsByType(
        parseAnikotoCards(
          main.length > 0 ? (main.html() ?? "") : html,
          this.baseUrl,
        ),
        type,
      );
    };

    try {
      const cards = await fetchSearchCards(search);
      let matched = matchAnikotoCard(
        cards,
        title,
        year,
        effectiveSeason,
        altTitle,
      );

      if (!matched && effectiveSeason && effectiveSeason > 1) {
        const seasonCards = await fetchSearchCards(
          `${search} Season ${effectiveSeason}`,
        );
        if (seasonCards.length > 0) {
          matched = matchAnikotoCard(
            seasonCards,
            title,
            year,
            effectiveSeason,
            altTitle,
          );
        }
      }

      if (matched) {
        cache.set(cacheKey, matched, TTL_MS.provider);
      }
      return matched;
    } catch (error) {
      this.logger.warn(`Title search failed | ${title} | ${error}`);
      return null;
    }
  }

  private async resolveSlug(content: ContentDetail): Promise<string | null> {
    if (content.anikotoId) return content.anikotoId;
    const card = await this.searchTitle(
      content.title,
      content.type,
      content.year,
      content.season,
      content.altTitle,
    );
    return card?.slug ?? null;
  }

  private async toPreview(
    card: AnikotoCard,
    type: ContentType,
    config: UserConfig,
    saveToDb = true,
  ): Promise<MetaPreview> {
    const tmdbDetail = await tmdb.searchDetail(
      card.title,
      type,
      card.year,
    );
    return ProviderService.buildCatalogPreview(
      {
        provider: this.name,
        externalId: card.slug,
        prefix: Prefix.ANIKOTO,
        title: card.title,
        type,
        sitePoster: card.poster ?? "",
        ...(card.year !== undefined ? { year: card.year } : {}),
        tmdbDetail,
        saveToDb,
        includeBackground: Boolean(card.poster),
      },
      config,
    );
  }

  private toMetaVideo(watch: AnikotoWatch, episode: AnikotoEpisode): MetaVideo {
    const released = episode.timestamp
      ? new Date(episode.timestamp * 1000).toISOString()
      : (watch.released ?? new Date(watch.year, 0, 1).toISOString());
    const video: MetaVideo = {
      id: `${Prefix.ANIKOTO}:${watch.slug}:1:${episode.number}`,
      title:
        watch.type === "movie"
          ? watch.title
          : `${watch.title} Episode ${episode.number}`,
      released,
      season: 1,
      episode: episode.number,
    };
    if (watch.poster) video.thumbnail = watch.poster;
    return video;
  }

  private async getEpisodes(
    animeId: string,
    referer: string = `${this.baseUrl}/`,
  ): Promise<AnikotoEpisode[]> {
    const cacheKey = `anikoto:episodes:${animeId}`;
    const cached: AnikotoEpisode[] | null = cache.get(cacheKey);
    if (cached) return cached;

    const url = `${this.baseUrl}/ajax/episode/list/${encodeURIComponent(animeId)}`;
    const data = await this.getJson<AnikotoEpisodeResponse>(url, referer);
    const html = data?.result;
    if (!html) return [];
    const episodes = parseAnikotoEpisodes(html);
    if (episodes.length > 0) {
      cache.set(cacheKey, episodes, 60 * 60 * 1000);
    }
    return episodes;
  }

  private async resolveEpisode(
    slug: string,
    episode: number,
  ): Promise<AnikotoEmbed[]> {
    const cacheKey = `anikoto:embeds:${slug}:${episode}`;
    const cached: AnikotoEmbed[] | null = cache.get(cacheKey);
    if (cached) return cached;

    return this.singleflight(cacheKey, async () => {
      const innerCached: AnikotoEmbed[] | null = cache.get(cacheKey);
      if (innerCached) return innerCached;

      const watch = await this.getWatch(slug);
      if (!watch?.animeId) return [];
      const watchUrl = `${this.baseUrl}/watch/${encodeURIComponent(slug)}/ep-${episode}`;
      const episodes = await this.getEpisodes(watch.animeId, watchUrl);
      const episodeData = selectAnikotoEpisode(episodes, episode);
      if (!episodeData?.ids) return [];

      const serversUrl = `${this.baseUrl}/ajax/server/list?servers=${encodeURIComponent(
        episodeData.ids,
      )}`;
      const servers = await this.getJson<AnikotoServerResponse>(
        serversUrl,
        watchUrl,
      );
      const serverHtml = servers?.result;
      if (!serverHtml) return [];

      const embeds: AnikotoEmbed[] = [];
      for (const audio of ["sub", "dub"] as Audio[]) {
        if (audio === "sub" && !episodeData.sub) continue;
        if (audio === "dub" && !episodeData.dub) continue;
        const linkId = parseAnikotoServerLink(serverHtml, audio);
        if (!linkId) continue;
        const resolvedUrl = `${this.baseUrl}/ajax/server?get=${encodeURIComponent(
          linkId,
        )}`;
        const resolved = await this.getJson<AnikotoResolveResponse>(
          resolvedUrl,
          watchUrl,
        );
        const result = resolved?.result ?? resolved;
        const embedUrl = result?.url;
        if (!embedUrl || !embedUrl.startsWith("http")) continue;
        const embed: AnikotoEmbed = {
          audio,
          embedUrl,
          referer: `${this.baseUrl}/`,
        };
        const skip = parseSkipTimes(result?.skip_data);
        if (skip) embed.skip = skip;
        embeds.push(embed);
      }

      if (embeds.length > 0) {
        cache.set(cacheKey, embeds, 30 * 60 * 1000);
      }
      return embeds;
    });
  }

  private async resolveMegaPlay(
    embedUrl: string,
    referer: string,
  ): Promise<MegaPlayResult | null> {
    const cacheKey = `anikoto:mega:${embedUrl}`;
    const cached: MegaPlayResult | null = cache.get(cacheKey);
    if (cached) return cached;

    return this.singleflight(cacheKey, async () => {
      const innerCached: MegaPlayResult | null = cache.get(cacheKey);
      if (innerCached) return innerCached;

      let pageUrl = embedUrl;
      let page = await this.getMegaPlayText(pageUrl, referer);
      if (!page) return null;

      let fileId = parseMegaPlayFileId(page);
      const iframe = parseMegaPlayIframe(page);
      if (!fileId && iframe) {
        let iframeUrl: string;
        try {
          iframeUrl = new URL(iframe, pageUrl).toString();
          if (new URL(iframeUrl).origin !== new URL(pageUrl).origin) {
            return null;
          }
        } catch {
          return null;
        }
        pageUrl = iframeUrl;
        page = await this.getMegaPlayText(pageUrl, referer);
        if (!page) return null;
        fileId = parseMegaPlayFileId(page);
      }

      const origin = new URL(pageUrl).origin;
      const result: MegaPlayResult = {
        embedUrl: pageUrl,
        origin,
        subtitles: [],
        embedAvailable: megaPlayPageAvailable(page),
      };
      if (!fileId) {
        return result;
      }

      const routes = await this.getMegaPlayRoutes(origin, pageUrl, page);
      let metadata: unknown = null;
      let sourceFile: string | null = null;
      for (const route of routes) {
        const url = `${origin}/${route}?id=${encodeURIComponent(fileId)}`;
        const answer = await this.getMegaPlayJson(url, `${origin}/`);
        if (!answer) continue;
        if (metadata === null) metadata = answer;
        const file = parseMegaPlaySourceFile(answer);
        if (file) {
          metadata = answer;
          sourceFile = file;
          break;
        }
      }

      if (metadata !== null) {
        const skip = parseSkipTimes(metadata);
        if (skip) result.skip = skip;
      }

      let failedHosts: readonly string[] | undefined = this.cdnHealth?.failed;
      if (sourceFile) {
        const health = await this.getCdnHealth();
        failedHosts = health.failed;
        const masterUrl = await this.resolveMegaPlayManifest(
          sourceFile,
          origin,
        );
        if (masterUrl) result.masterUrl = masterUrl;
      }

      result.subtitles = parseMegaPlayTracks(
        metadata,
        result.masterUrl,
        sourceFile ?? undefined,
        failedHosts,
      );

      if (result.masterUrl) {
        cache.set(cacheKey, result, 30 * 60 * 1000);
      }
      return result;
    });
  }

  private async getMegaPlayRoutes(
    origin: string,
    embedUrl: string,
    pageHtml: string,
  ): Promise<string[]> {
    const cacheKey = `anikoto:mega:routes:${origin}`;
    const cached: string[] | null = cache.get(cacheKey);
    if (cached) return cached;

    const $ = cheerio.load(pageHtml);
    const scripts = $("script[src]")
      .toArray()
      .map((element) => $(element).attr("src"))
      .filter((src): src is string => Boolean(src))
      .map((src) => absoluteUrl(src, embedUrl))
      .filter((url) => {
        try {
          return new URL(url).origin === origin;
        } catch {
          return false;
        }
      })
      .sort(
        (a, b) =>
          Number(b.toLowerCase().includes("newclient")) -
          Number(a.toLowerCase().includes("newclient")),
      );

    let routes: string[] | null = null;
    for (const script of scripts.slice(0, MEGAPLAY_SCRIPT_LOOKUPS)) {
      const text = await this.getMegaPlayText(script, embedUrl);
      if (!text) continue;
      const found = parseMegaPlayRoutes(text);
      if (found.length > 0) {
        routes = found;
        break;
      }
    }
    const result = routes
      ? [...new Set([...routes, MEGAPLAY_FALLBACK_ROUTE])]
      : [MEGAPLAY_FALLBACK_ROUTE];
    if (routes) {
      cache.set(cacheKey, result, 30 * 60 * 1000);
    }
    return result;
  }

  private async resolveMegaPlayManifest(
    file: string,
    origin: string,
  ): Promise<string | null> {
    const files = [file];
    const legacy = megaPlayRenditionUrl(file);
    if (legacy) files.push(legacy);
    const newerLegacy = megaPlayRenditionUrl(file, "index-f1.m3u8");
    if (newerLegacy) files.push(newerLegacy);

    for (const candidate of files) {
      for (const url of await this.cdnCandidates(candidate)) {
        const body = await this.getMegaPlayText(url, `${origin}/`, 12000);
        if (!megaPlayManifestCanPlay(body)) continue;
        const variant = megaPlayBestVariant(url, body!);
        if (!variant) return url;
        for (const variantUrl of await this.cdnCandidates(variant)) {
          const variantBody = await this.getMegaPlayText(
            variantUrl,
            `${origin}/`,
            12000,
          );
          if (megaPlayManifestCanPlay(variantBody)) return variantUrl;
        }
        return url;
      }
    }
    return null;
  }

  private async cdnCandidates(url: string): Promise<string[]> {
    const health = await this.getCdnHealth();
    const candidates = [url];
    if (health.fallback) {
      try {
        const parsed = new URL(url);
        if (parsed.hostname !== health.fallback) {
          const fallback = new URL(url);
          fallback.hostname = health.fallback;
          candidates.push(fallback.toString());
        }
      } catch {
        // Leave the original URL alone when it cannot be parsed.
      }
    }
    try {
      const parsed = new URL(url);
      if (health.failed.includes(parsed.hostname) && candidates.length > 1) {
        return [candidates[1]!, candidates[0]!];
      }
    } catch {
      // Ignore malformed URLs; the original candidate still gets tried.
    }
    return [...new Set(candidates)];
  }

  private async getCdnHealth(): Promise<CdnHealth> {
    if (this.cdnHealth && this.cdnHealth.expiresAt > Date.now()) {
      return this.cdnHealth;
    }
    const health: CdnHealth = {
      failed: [],
      expiresAt: Date.now() + 5 * 60 * 1000,
    };
    const data = await this.getMegaPlayJson<{
      fallback?: string;
      failed?: string[];
    }>(`${MEGAPLAY_ORIGIN}/lib/check_domain.json`, `${MEGAPLAY_ORIGIN}/`, 8000);
    if (data?.fallback && typeof data.fallback === "string") {
      health.fallback = data.fallback;
    }
    if (Array.isArray(data?.failed)) {
      health.failed = data.failed.filter(
        (host): host is string => typeof host === "string",
      );
    }
    this.cdnHealth = health;
    return health;
  }

  private async getHtml(url: string): Promise<string | null> {
    return await axiosGet<string>(url, {
      timeout: 15000,
      headers: {
        ...this.headers,
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        Referer: `${this.baseUrl}/`,
      },
    });
  }

  private async getJson<T>(url: string, referer: string): Promise<T | null> {
    return await axiosGet<T>(url, {
      timeout: 15000,
      headers: {
        ...this.headers,
        Accept: "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        Referer: referer,
      },
    });
  }

  private async getMegaPlayText(
    url: string,
    referer: string,
    timeoutMs: number = 15000,
    extraHeaders?: Record<string, string>,
  ): Promise<string | null> {
    if (!isSafePublicUrl(url)) return null;
    try {
      let currentUrl = url;
      for (
        let redirects = 0;
        redirects <= MAX_MEGAPLAY_REDIRECTS;
        redirects++
      ) {
        if (!isSafePublicUrl(currentUrl)) return null;
        const response = await fetch(currentUrl, {
          headers: {
            "User-Agent": ENV.USER_AGENT,
            Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
            Referer: referer,
            ...extraHeaders,
          },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "manual",
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (!location || redirects === MAX_MEGAPLAY_REDIRECTS) return null;
          const nextUrl = new URL(location, currentUrl).toString();
          if (!isSafePublicUrl(nextUrl)) return null;
          currentUrl = nextUrl;
          continue;
        }

        if (!response.ok) return null;
        return await response.text();
      }
      return null;
    } catch {
      return null;
    }
  }

  private async getMegaPlayJson<T>(
    url: string,
    referer: string,
    timeoutMs: number = 15000,
  ): Promise<T | null> {
    const body = await this.getMegaPlayText(url, referer, timeoutMs, {
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
    });
    if (!body) return null;
    try {
      return JSON.parse(body) as T;
    } catch {
      return null;
    }
  }
}
