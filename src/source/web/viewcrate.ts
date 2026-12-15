import * as cheerio from "cheerio";
import * as crypto from "crypto";
import { axiosGet, axiosPost } from "../../utils/axios.js";
import { getFlareSolverr } from "../../utils/browser/flaresolverr.js";
import { VIEWCRATE_ORIGIN } from "../../utils/constant.js";
import { ViewcrateError } from "../../utils/error.js";
import { parseSizeToGb } from "../../utils/format.js";
import { Logger } from "../../utils/logger.js";
import { EpisodeHoster, getHosterFromUrl, Hoster } from "../hoster/hoster.js";
import { getUrlsFromDecryptit } from "./decryptit.js";

interface ViewcrateCnl {
  crypted: string;
  jk: string;
}

const logger = new Logger("VIEWCRATE");

/** Sometimes miss links */
export async function getUrlsFromViewcrate(url: string) {
  const publicId = new URL(url).pathname.replace(/\/+$/, "").split("/").pop();
  if (!publicId) throw new ViewcrateError("No public id");
  const viewcrateCryptUrl = `${VIEWCRATE_ORIGIN}/api/cnl_encrypt/${publicId}`;
  const cnlHtml = await axiosPost<ViewcrateCnl>(viewcrateCryptUrl);
  if (!cnlHtml) throw new ViewcrateError("No cnl html");
  return await getUrlsFromCnl(cnlHtml);
}

/** Has all links */
export async function getUrlsFromViewcrateDlc(url: string) {
  logger.log(`GET viewcrate dlc | ${url}`);
  const response = await getFlareSolverr(url, "viewcrate", 2);
  const html = response?.solution?.response;
  if (!html) throw new ViewcrateError("No html");
  if (html.toLowerCase().includes("protected content")) {
    throw new ViewcrateError("Protected content");
  }

  const $ = cheerio.load(html);
  const link = await extractDlcUrl($);
  if (!link) throw new ViewcrateError("No dlc link");
  const dlcUrl = new URL(link, VIEWCRATE_ORIGIN).toString();
  const dlc = await axiosGet<string>(dlcUrl);
  if (!dlc) throw new ViewcrateError("No dlc content");

  const urls = await getUrlsFromDecryptit(dlc);
  const episodes = extractEpisodeHosters($);
  return { urls, episodes };
}

async function extractDlcUrl($: cheerio.CheerioAPI): Promise<string | undefined> {
  const attr = $("main > div").eq(2).attr("data-resolve-url");
  if (!attr) throw new ViewcrateError("No DLC link");
  const token = attr.replace("/c/", "").split("/")[0];
  if (!token) throw new ViewcrateError("No DLC link");
  const dlcUrl = new URL(`/api/dlc_url/${token}`, VIEWCRATE_ORIGIN).toString();
  const finalDlcUrl = await axiosGet<{ url: string }>(dlcUrl);
  return finalDlcUrl?.url;
}

export async function getDlcUrl(html: string): Promise<string | undefined> {
  return extractDlcUrl(cheerio.load(html));
}

function extractEpisodeHosters($: cheerio.CheerioAPI): EpisodeHoster[] {
  const episodes: EpisodeHoster[] = [];
  $("main > div")
    .eq(2)
    .children()
    .each((_, episode) => {
      const $episode = $(episode);
      const episodeTitle = $episode.find("h2").text();
      const epMatch = episodeTitle.match(/(?:S\d+)?E(\d+)/i);
      const ep = epMatch?.[1]
        ? parseInt(epMatch[1], 10)
        : parseInt(episodeTitle.replace(/.*E/i, ""), 10);
      if (Number.isNaN(ep)) return;

      const data: { hoster: Hoster; size: string }[] = [];
      $episode.find(`div[class^="y_"]`).each((_, hosterEl) => {
        const $hoster = $(hosterEl);
        const size = parseSizeToGb($hoster.find("span").last().text());
        for (const [key, value] of Object.entries($hoster.attr() || {})) {
          if (key.startsWith("data-") && value) {
            const hoster = getHosterFromUrl(value);
            if (hoster) data.push({ size, hoster });
          }
        }
      });
      episodes.push({ ep, data });
    });
  return episodes;
}

export function getEpisodeHosters(html: string): EpisodeHoster[] {
  return extractEpisodeHosters(cheerio.load(html));
}

export function parseJkAndCryptedFromHtml(html: string): {
  crypted: string;
  jk: string;
} {
  const cryptedMatch = html.match(/"crypted":"([^"]+)"/);
  return {
    crypted: cryptedMatch?.[1] ?? "",
    jk: parseJk(html),
  };
}

function parseJk(jk: string) {
  return jk.match(/return\s+['"]([^'"]+)['"]/)?.[1] ?? "";
}

async function getUrlsFromCnl(viewcrateCnl: ViewcrateCnl) {
  const parsedJk = parseJk(viewcrateCnl.jk);
  return decryptCnl(parsedJk, viewcrateCnl.crypted);
}

function decryptCnl(jk: string, crypted: string) {
  const key = Buffer.from(jk, "hex");
  const combined = Buffer.from(crypted, "base64");
  if (key.length !== 16 || combined.length <= 16) {
    throw new ViewcrateError("Invalid CNL payload");
  }
  const iv = combined.subarray(0, 16);
  const encrypted = combined.subarray(16);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  const text = decrypted.toString("utf8");
  return text.match(/https?:\/\/[^\s"'<>]+/g) || [];
}

export function decodeViewcrateToken(raw: string) {
  const encoded = raw.trim();
  if (!encoded) return null;
  try {
    const normalized = encoded
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
    const decoded = Buffer.from(normalized, "base64").toString("utf8").trim();
    return /^[a-f0-9]{16,}$/i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}
