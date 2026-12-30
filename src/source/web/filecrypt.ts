import * as cheerio from "cheerio";
import { axiosGet } from "../../utils/axios.js";
import { getFlareSolverr } from "../../utils/browser/flaresolverr.js";
import { FILECRYPT_ORIGIN } from "../../utils/constant.js";
import { FilecryptError, handleError } from "../../utils/error.js";
import { parseSizeToGb } from "../../utils/format.js";
import { Logger } from "../../utils/logger.js";
import { EpisodeHoster, getHosterFromUrl, Hoster } from "../hoster/hoster.js";
import { getUrlsFromDecryptit } from "./decryptit.js";

const session = "filecrypt";
const logger = new Logger("FILECRYPT");
const DLC_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export async function getUrlsFromFilecrypt(url: string) {
  const response = await getFlareSolverr(url, session, 0);
  const html = response?.solution?.response;
  if (!html) throw new FilecryptError("No html");

  const $ = cheerio.load(html);
  const episodes = extractEpisodeHosters($);
  if (episodes.length === 0) throw new FilecryptError("No available episodes");

  const dlcButtonAttrs = $("button.dlcdownload").attr() || {};
  let dlcId = "";
  for (const [key, value] of Object.entries(dlcButtonAttrs)) {
    if (key.startsWith("data-") && value) {
      dlcId = value;
      break;
    }
  }
  if (!dlcId || !DLC_ID_REGEX.test(dlcId)) {
    throw new FilecryptError("No valid dlcId found");
  }

  const dlc = await getDlcFromFilecryptId(dlcId);
  const urls = await getUrlsFromDecryptit(dlc);
  return { urls, episodes };
}

function extractEpisodeHosters($: cheerio.CheerioAPI): EpisodeHoster[] {
  // Use Map<number, ...> instead of plain Object.groupBy so table order is preserved
  const byEpisode = new Map<number, { hoster: Hoster; size: string }[]>();
  $("table tbody tr").each((_, file) => {
    const $file = $(file);
    if ($file.find("i").hasClass("offline")) return;

    const title = $file.find("td").eq(1).text();
    const match = title.match(/(?:S\d+E|Ep(?:isode)?\.?\s*|\bE)(\d+)/i);
    if (!match?.[1]) {
      handleError(
        new FilecryptError("No ep found"),
        logger,
        `Fail parse ep ${title}`,
      );
      return;
    }
    const ep = parseInt(match[1], 10);
    const hostUrl = $file.find("a.external_link").attr("href");
    if (!hostUrl) return;
    const hoster = getHosterFromUrl(hostUrl);
    if (!hoster) return;

    const size = parseSizeToGb($file.find("td").eq(2).text());
    const list = byEpisode.get(ep) ?? [];
    list.push({ hoster, size });
    byEpisode.set(ep, list);
  });

  return Array.from(byEpisode.entries()).map(([ep, data]) => ({ ep, data }));
}

export function getEpisodeHosters(html: string): EpisodeHoster[] {
  return extractEpisodeHosters(cheerio.load(html));
}

export async function getDlcFromFilecryptId(dlcId: string) {
  if (!DLC_ID_REGEX.test(dlcId)) {
    throw new FilecryptError("Invalid dlcId");
  }
  const filecryptDlcUrl = `${FILECRYPT_ORIGIN}/DLC/${encodeURIComponent(dlcId)}.dlc`;
  const dlcContent = await axiosGet<string>(filecryptDlcUrl);
  if (!dlcContent) throw new FilecryptError("No dlcContent");
  return dlcContent;
}
