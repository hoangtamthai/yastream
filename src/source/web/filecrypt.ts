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
  if (!dlcId) throw new FilecryptError("No dlcId found");

  const dlc = await getDlcFromFilecryptId(dlcId);
  const urls = await getUrlsFromDecryptit(dlc);
  return { urls, episodes };
}

function extractEpisodeHosters($: cheerio.CheerioAPI): EpisodeHoster[] {
  const files: { hoster: Hoster; size: string; ep: number }[] = [];
  $("table tbody tr").each((_, file) => {
    const $file = $(file);
    if ($file.find("i").hasClass("offline")) return;

    const title = $file.find("td").eq(1).text();
    const match = title.match(/(?:S\d+)?E(\d+)/i);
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
    files.push({ hoster, size, ep });
  });

  const episodeMap = Object.groupBy(files, (file) => file.ep.toString());
  const episodes: EpisodeHoster[] = [];
  for (const episodeFiles of Object.values(episodeMap)) {
    if (!episodeFiles || episodeFiles.length === 0) continue;
    const firstFile = episodeFiles[0];
    if (!firstFile) continue;
    episodes.push({
      ep: firstFile.ep,
      data: episodeFiles.map(({ hoster, size }) => ({ hoster, size })),
    });
  }
  return episodes;
}

export function getEpisodeHosters(html: string): EpisodeHoster[] {
  return extractEpisodeHosters(cheerio.load(html));
}

export async function getDlcFromFilecryptId(dlcId: string) {
  const filecryptDlcUrl = `${FILECRYPT_ORIGIN}/DLC/${dlcId}.dlc`;
  const dlcContent = await axiosGet<string>(filecryptDlcUrl);
  if (!dlcContent) throw new FilecryptError("No dlcContent");
  return dlcContent;
}
